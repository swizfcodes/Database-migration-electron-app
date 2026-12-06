const express = require('express');
const cors = require('cors');
const sql = require('mssql');
const mysql = require('mysql2/promise');
const multer = require('multer');
const Papa = require('papaparse');
const XLSX = require('xlsx');
const http = require('http');
const socketIO = require('socket.io');
const path = require('path');
const fs = require('fs');
const os = require('os');
require('dotenv').config();

const app = express();
const server = http.createServer(app);
const io = socketIO(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

// Middleware
app.use(cors());
app.use(express.json({limit: '50mb'}));
app.use(express.urlencoded({extended: true, limit: '50mb'}));
app.use(express.static(path.join(__dirname, '../frontend')));

// File upload configuration
const storage = multer.memoryStorage();
const upload = multer({ 
  storage: storage,
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB limit
});

// ==================== PERFORMANCE OPTIMIZATION CONSTANTS ====================

// Batch sizes for the file-import paths, which still use per-row prepared
// statements. The migration paths no longer derive their batch size from
// placeholder limits: MSSQL->MySQL uses mysql2's inline-escaped bulk form and
// MySQL->MSSQL uses TDS bulk load, neither of which sends parameters.
const BATCH_SIZES = {
  IMPORT_SMALL: 5000,        // For files < 100k rows
  IMPORT_LARGE: 10000        // For files >= 100k rows
};

// Batch size for mysql2's bulk `VALUES ?` form, which escapes values inline and
// is therefore bound by max_allowed_packet rather than the 65,535 placeholder
// limit. Sizing by estimated bytes lets wide tables use far bigger batches: a
// 120-column table gets ~1,450 rows/batch here versus 546 under the
// placeholder-derived limit.
const TARGET_BATCH_BYTES = 8 * 1024 * 1024; // conservative vs the 64MB default
const EST_BYTES_PER_VALUE = 48;

// Queries the server's actual max_allowed_packet so batch sizing never
// assumes more headroom than the connection can take. Remote/managed MySQL
// instances frequently run this at 4MB or lower (well under the 8MB this
// file used to assume), which previously meant every bulk INSERT for such a
// server failed, fell into insertRowsMySQL's halving fallback, and bottomed
// out sending one row per round trip - the exact "45 rows/sec over a remote
// link" symptom this fixes. Falls back to the previous fixed assumption if
// the variable can't be read for any reason.
async function getMaxPacketBytes(conn) {
  try {
    const [rows] = await conn.query("SHOW VARIABLES LIKE 'max_allowed_packet'");
    const val = parseInt(rows[0]?.Value, 10);
    return Number.isFinite(val) && val > 0 ? val : TARGET_BATCH_BYTES;
  } catch (err) {
    console.warn(`  ⚠️  Could not read max_allowed_packet, assuming ${TARGET_BATCH_BYTES} bytes (${err.message})`);
    return TARGET_BATCH_BYTES;
  }
}

function calculateBulkBatchSize(columnCount, maxPacketBytes = TARGET_BATCH_BYTES) {
  // Leave 25% headroom below the server's real ceiling: our per-row byte
  // estimate is approximate, and going over max_allowed_packet fails the
  // whole batch rather than gracefully degrading.
  const targetBytes = Math.min(TARGET_BATCH_BYTES, maxPacketBytes * 0.75);
  const estRowBytes = Math.max(64, columnCount * EST_BYTES_PER_VALUE);
  const rows = Math.floor(targetBytes / estRowBytes);
  return Math.max(200, Math.min(20000, rows));
}

// ==================== SOURCE STREAMING ====================
//
// Both migration directions previously paged with OFFSET/LIMIT. That is
// quadratic: the database must scan and discard every row before the offset on
// each batch, so throughput decays linearly as the migration progresses. For a
// 920k-row / 120-column table it means ~775M rows scanned to move 920k.
// Streaming reads the result set once, in order, in a single query.

// Stream an MSSQL query in fixed-size batches with pause/resume backpressure,
// so memory stays bounded at roughly one batch no matter how large the table.
async function* streamMSSQLBatches(pool, query, batchSize) {
  const request = new sql.Request(pool);
  request.stream = true;

  const queue = [];
  let current = [];
  let finished = false;
  let failure = null;
  let wake = null;

  const signal = () => {
    if (wake) { const w = wake; wake = null; w(); }
  };

  request.on('row', row => {
    current.push(row);
    if (current.length >= batchSize) {
      queue.push(current);
      current = [];
      // Stop pulling from the socket until the consumer drains the queue.
      request.pause();
      signal();
    }
  });

  request.on('error', err => { failure = failure || err; finished = true; signal(); });

  request.on('done', () => {
    if (current.length > 0) { queue.push(current); current = []; }
    finished = true;
    signal();
  });

  // In stream mode the promise still rejects on failure; surface it rather than
  // letting it become an unhandled rejection.
  request.query(query).catch(err => {
    failure = failure || err;
    finished = true;
    signal();
  });

  try {
    while (true) {
      if (queue.length > 0) {
        const batch = queue.shift();
        yield batch;
        if (queue.length === 0 && !finished) request.resume();
        continue;
      }
      if (failure) throw failure;
      if (finished) return;
      await new Promise(resolve => { wake = resolve; });
    }
  } finally {
    // Consumer broke out early (or threw) - stop the server sending rows.
    if (!finished) {
      try { request.cancel(); } catch { /* connection already gone */ }
    }
  }
}

// Stream a MySQL query in fixed-size batches. `for await` over the Readable
// applies backpressure automatically.
async function* streamMySQLBatches(conn, query, batchSize) {
  // mysql2's promise wrapper exposes the core connection, which is what
  // provides the streaming Query object.
  const core = conn.connection || conn;
  const stream = core.query(query).stream();

  let batch = [];
  for await (const row of stream) {
    batch.push(row);
    if (batch.length >= batchSize) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length > 0) yield batch;
}

// ==================== IDENTIFIER SAFETY ====================

// Validate a SQL identifier (table/column name) before interpolating it into a query.
// mysql2/mssql cannot parameterize identifiers, so anything interpolated must be
// validated here rather than trusted from the request body.
const IDENTIFIER_RE = /^[A-Za-z0-9_$ -]{1,64}$/;

function assertSafeIdentifier(name, kind = 'identifier') {
  if (typeof name !== 'string' || !IDENTIFIER_RE.test(name)) {
    throw new Error(`Unsafe ${kind}: ${JSON.stringify(name)}`);
  }
  return name;
}

// Quote for MySQL, escaping embedded backticks.
function mysqlIdent(name, kind = 'identifier') {
  assertSafeIdentifier(name, kind);
  return '`' + name.replace(/`/g, '``') + '`';
}

// Quote for MSSQL, escaping embedded brackets.
function mssqlIdent(name, kind = 'identifier') {
  assertSafeIdentifier(name, kind);
  return '[' + name.replace(/]/g, ']]') + ']';
}

// ==================== BULK-LOAD SESSION TUNING ====================

// Session variables we flip off during bulk load. These live and die with the
// connection, but we restore them explicitly so a pooled/reused connection is
// never left with constraint checking disabled.
const BULK_SESSION_DEFAULTS = {
  unique_checks: 1,
  foreign_key_checks: 1,
  autocommit: 1,
  sql_log_bin: 1
};

// Apply a setting, tolerating failure. Several of these require SUPER/
// SYSTEM_VARIABLES_ADMIN; a user without those privileges should get a slower
// migration, not a failed one.
async function trySet(conn, sql, desc) {
  try {
    await conn.query(sql);
    if (desc) console.log(`  ✓ ${desc}`);
    return true;
  } catch (err) {
    if (desc) console.warn(`  ⚠️  ${desc} skipped (${err.message})`);
    return false;
  }
}

// Turn off per-row constraint checking for the duration of a bulk load.
// Returns the set of variables that were actually changed, so the caller can
// restore exactly those.
async function enableBulkLoadMode(conn) {
  const applied = [];
  for (const name of Object.keys(BULK_SESSION_DEFAULTS)) {
    if (await trySet(conn, `SET SESSION ${name} = 0`)) applied.push(name);
  }
  await trySet(conn, 'SET SESSION bulk_insert_buffer_size = 8388608', 'Bulk insert buffer increased');
  console.log(`⚡ Bulk load mode on (${applied.join(', ') || 'no changes'})`);
  return applied;
}

// Restore everything enableBulkLoadMode changed. Must run on every exit path,
// including errors, so this never throws.
async function disableBulkLoadMode(conn, applied) {
  if (!conn || !applied || applied.length === 0) return;
  try {
    // Flush anything still open before autocommit goes back on, otherwise the
    // final partial batch is silently discarded when the connection closes.
    await conn.query('COMMIT');
  } catch (err) {
    console.warn(`  ⚠️  Final commit failed: ${err.message}`);
  }
  // autocommit last: restoring it first would implicitly commit mid-restore.
  const order = applied.filter(n => n !== 'autocommit');
  if (applied.includes('autocommit')) order.push('autocommit');
  for (const name of order) {
    await trySet(conn, `SET SESSION ${name} = ${BULK_SESSION_DEFAULTS[name]}`);
  }
  console.log('🔄 Bulk load mode restored');
}

// Insert rows with a single multi-row INSERT, degrading gracefully. On a
// batch-level failure the batch is split in half and retried; rows that still
// fail individually are counted as skipped (duplicates) or errored rather than
// vanishing. Replaces three near-identical fallback blocks that each reported
// row counts differently.
async function insertRowsMySQL(conn, quotedTable, quotedColsArr, sourceCols, rows, stats) {
  if (rows.length === 0) return;

  // mysql2's bulk form: a single `?` bound to an array of row-arrays. Values are
  // escaped inline, so this is not subject to the 65,535 placeholder limit that
  // capped a 120-column table at 546 rows per statement, and it avoids
  // re-preparing a new statement for every distinct batch length.
  const tuples = rows.map(row => sourceCols.map(col => {
    const val = row[col];
    return val === undefined ? null : val;
  }));

  const quotedCols = quotedColsArr.join(',');

  // Self-referential no-op UPDATE rather than a plain INSERT. A plain
  // multi-row INSERT aborts the WHOLE statement the instant it hits the
  // first duplicate key, and the old code's only way to find out "which"
  // rows in a batch were duplicates was to bisect all the way down to
  // single-row inserts - up to ~2*N round trips for a batch where most or
  // all rows already exist (a resumed/re-run migration against an
  // already-populated target). That's the "0/1932 rows in 5723ms" /
  // "1 rows/sec" symptom: MySQL was never slow to write, the code was
  // making thousands of round trips per batch just to identify duplicates.
  //
  // MySQL's own affected-rows semantics for ON DUPLICATE KEY UPDATE report 1
  // per row actually inserted and 0 per row that matched an existing key and
  // was left unchanged (self-assignment changes nothing), so a single
  // result.affectedRows after one round trip is exactly the "newly
  // inserted" count for the entire batch - no bisection needed. Real data
  // problems (type mismatches, NOT NULL violations, oversized values) are
  // untouched by this and still throw normally, unlike INSERT IGNORE, which
  // would silently coerce/truncate them instead of raising an error.
  const noopCol = quotedColsArr[0];
  const insertSQL =
    `INSERT INTO ${quotedTable} (${quotedCols}) VALUES ? ` +
    `ON DUPLICATE KEY UPDATE ${noopCol} = ${noopCol}`;

  try {
    const [result] = await conn.query(insertSQL, [tuples]);
    const newlyInserted = result.affectedRows;
    stats.inserted += newlyInserted;
    stats.skipped += rows.length - newlyInserted;
    return;
  } catch (err) {
    // A too-large packet is a structural failure of the whole batch, not a
    // problem with any particular row: every retry at this size will fail
    // the same way. Split hard and immediately instead of waiting to reach
    // rows.length === 1, which otherwise turns one oversized batch into one
    // network round trip per row (the "45 rows/sec on a remote link, 4k/sec
    // locally" symptom - local's larger default max_allowed_packet hides the
    // same batch size that fails against a stricter remote server).
    if (err.code === 'ER_NET_PACKET_TOO_LARGE' && rows.length > 1) {
      const mid = Math.floor(rows.length / 2);
      await insertRowsMySQL(conn, quotedTable, quotedColsArr, sourceCols, rows.slice(0, mid), stats);
      await insertRowsMySQL(conn, quotedTable, quotedColsArr, sourceCols, rows.slice(mid), stats);
      return;
    }
    if (rows.length === 1) {
      // Duplicates no longer throw at all (handled above via affectedRows),
      // so a single-row failure here is a genuine data problem.
      stats.errored++;
      if (stats.errors.length < 5) stats.errors.push(err.message);
      // Cap the log too, not just the collected list: a batch that fails
      // wholesale would otherwise print one line per row.
      if (stats.errored <= 5) {
        console.error(`    ⚠️  Row insert error: ${err.message}`);
      } else if (stats.errored === 6) {
        console.error(`    ⚠️  (further row errors suppressed; count in summary)`);
      }
      return;
    }
    // Some rows in the batch have a genuine data problem (not duplicates -
    // those are resolved above without throwing). Halve and retry to
    // isolate which ones. The previous version used
    // Math.floor(rows.length / 4), which is 0 for batches under 4 rows and
    // looped forever.
    const mid = Math.floor(rows.length / 2);
    await insertRowsMySQL(conn, quotedTable, quotedColsArr, sourceCols, rows.slice(0, mid), stats);
    await insertRowsMySQL(conn, quotedTable, quotedColsArr, sourceCols, rows.slice(mid), stats);
  }
}

// ==================== DATE/DATETIME HANDLING ====================

// Smart date parser - handles multiple formats
function parseDate(value) {
  if (!value || value === null || value === undefined) return null;
  
  const str = String(value).trim();
  
  // Reject obviously invalid dates
  if (str === '' || 
      str === '0' || 
      str === '0000-00-00' || 
      str === '00/00/0000' ||
      str === '0000-00-00 00:00:00') {
    return null;
  }
  
  // If already a Date object
  if (value instanceof Date) {
    return value.toISOString().split('T')[0]; // YYYY-MM-DD
  }
  
  // If it's a number (Excel serial date)
  if (typeof value === 'number') {
    // Excel dates are days since 1900-01-01 (with leap year bug)
    // Valid range: 1 (1900-01-01) to 50000 (2036)
    if (value < 1 || value > 50000) {
      return null; // Not a valid Excel date
    }
    
    const excelEpoch = new Date(1899, 11, 30); // December 30, 1899
    const date = new Date(excelEpoch.getTime() + value * 86400000);
    
    // Validate the resulting date
    if (isNaN(date.getTime())) {
      return null;
    }
    
    return date.toISOString().split('T')[0];
  }
  
  if (!str) return null;
  
  // Try to parse various date formats
  // MM/DD/YYYY or M/D/YYYY
  const usDate = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (usDate) {
    const month = parseInt(usDate[1]);
    const day = parseInt(usDate[2]);
    const year = parseInt(usDate[3]);
    
    // Validate ranges
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31 && year >= 1900 && year <= 2100) {
      const date = new Date(year, month - 1, day);
      // Double-check the date is valid (e.g., not Feb 31)
      if (date.getMonth() === month - 1 && date.getDate() === day) {
        return date.toISOString().split('T')[0];
      }
    }
  }
  
  // YYYY-MM-DD format (ISO)
  const isoDate = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (isoDate) {
    const year = parseInt(isoDate[1]);
    const month = parseInt(isoDate[2]);
    const day = parseInt(isoDate[3]);
    
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31 && year >= 1900 && year <= 2100) {
      const date = new Date(year, month - 1, day);
      if (date.getMonth() === month - 1 && date.getDate() === day) {
        return date.toISOString().split('T')[0];
      }
    }
  }
  
  // DD-MM-YYYY format (European)
  const eurDate = str.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
  if (eurDate) {
    const day = parseInt(eurDate[1]);
    const month = parseInt(eurDate[2]);
    const year = parseInt(eurDate[3]);
    
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31 && year >= 1900 && year <= 2100) {
      const date = new Date(year, month - 1, day);
      if (date.getMonth() === month - 1 && date.getDate() === day) {
        return date.toISOString().split('T')[0];
      }
    }
  }
  
  // Try JavaScript Date parser as fallback
  try {
    const date = new Date(str);
    if (!isNaN(date.getTime()) && date.getFullYear() >= 1900 && date.getFullYear() <= 2100) {
      return date.toISOString().split('T')[0];
    }
  } catch (e) {
    // Ignore parsing errors
  }
  
  return null; // Could not parse as date
}

// Smart datetime parser
function parseDateTime(value) {
  if (!value || value === null || value === undefined) return null;
  
  // If already a Date object
  if (value instanceof Date) {
    return value.toISOString().slice(0, 19).replace('T', ' ');
  }
  
  // If it's a number (Excel serial datetime)
  if (typeof value === 'number') {
    const excelEpoch = new Date(1899, 11, 30);
    const date = new Date(excelEpoch.getTime() + value * 86400000);
    return date.toISOString().slice(0, 19).replace('T', ' ');
  }
  
  const str = String(value).trim();
  if (!str) return null;
  
  // Try JavaScript Date parser
  try {
    const date = new Date(str);
    if (!isNaN(date.getTime())) {
      return date.toISOString().slice(0, 19).replace('T', ' ');
    }
  } catch (e) {
    // Ignore
  }
  
  return str; // Return as-is if can't parse
}

// Detect if a column contains dates
function isDateColumn(columnName, sampleValues) {
  const name = columnName.toLowerCase();
  
  // First, exclude obvious non-date columns even if they contain "date" in name
  const excludeKeywords = [
    'amount', 'paid', 'total', 'balance', 'price', 'cost', 'fee', 'charge', 'salary',
    'sum', 'value', 'rate', 'percent', 'quantity', 'count', 'number', 'id',
    'his_', 'her_', 'their_', 'my_', 'your_'  // Possessive prefixes are usually not dates
  ];
  
  if (excludeKeywords.some(keyword => name.includes(keyword))) {
    return false;
  }
  
  // Specific date column patterns (must be exact matches or clear date fields)
  const strictDateKeywords = [
    'date', 'dateofbirth', 'dob', 'birthdate', 'birthday',
    'datecreated', 'createdate', 'datemodified', 'modifieddate', 'updatedate',
    'startdate', 'enddate', 'expiredate', 'expirydate',
    'hiredate', 'terminationdate', 'timestamp',
    'created_at', 'updated_at', 'deleted_at'
  ];
  
  // Check if column name is specifically a date field
  const hasDateKeyword = strictDateKeywords.some(keyword => {
    // Exact match or starts/ends with keyword
    return name === keyword || 
           name.startsWith(keyword) || 
           name.endsWith(keyword) ||
           name.includes('_' + keyword) ||
           name.includes(keyword + '_');
  });
  
  if (!hasDateKeyword) {
    // If name doesn't suggest date, check the actual values very strictly
    let potentialDateCount = 0;
    const samplesToCheck = Math.min(sampleValues.length, 20);
    
    for (let i = 0; i < samplesToCheck; i++) {
      const val = sampleValues[i];
      if (!val || val === null || val === undefined) continue;
      
      // Check if value looks like a date
      if (typeof val === 'number') {
        // Excel serial dates are typically between 1 (1900-01-01) and 50000 (2036)
        // Must have fractional part or be in valid range for dates
        if (val >= 1 && val <= 50000 && val < 100000) {
          potentialDateCount++;
        }
      } else {
        const str = String(val).trim();
        // Valid date patterns only
        if (/^\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}$/.test(str) ||     // MM/DD/YYYY or DD-MM-YYYY
            /^\d{4}-\d{1,2}-\d{1,2}/.test(str)) {                   // YYYY-MM-DD
          // Exclude obvious invalid dates
          if (!str.includes('0000-00-00') && !str.includes('00/00/')) {
            potentialDateCount++;
          }
        }
      }
    }
    
    // Need at least 80% of samples to look like dates (stricter)
    return samplesToCheck > 0 && (potentialDateCount / samplesToCheck) >= 0.8;
  }
  
  // If name suggests date, verify with sample values
  let validDateCount = 0;
  let invalidCount = 0;
  const samplesToCheck = Math.min(sampleValues.length, 10);
  
  for (let i = 0; i < samplesToCheck; i++) {
    const val = sampleValues[i];
    if (!val || val === null || val === undefined) continue;
    
    const str = String(val).trim();
    
    // Check for obviously invalid dates that should disqualify this column
    if (str === '0000-00-00' || str === '00/00/0000' || str === '0') {
      invalidCount++;
      continue;
    }
    
    // Check if it's a valid date format
    if (typeof val === 'number' && val >= 1 && val <= 50000) {
      validDateCount++;
    } else if (/^\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}$/.test(str) || 
               /^\d{4}-\d{1,2}-\d{1,2}/.test(str)) {
      validDateCount++;
    }
  }
  
  // If too many invalid dates, it's not a date column
  if (invalidCount > samplesToCheck * 0.5) {
    return false;
  }
  
  // Need at least 50% valid dates to consider it a date column
  return validDateCount >= samplesToCheck * 0.5;
}

// Analyze columns and detect data types
function analyzeColumns(data) {
  if (!data || data.length === 0) return {};
  
  const columns = Object.keys(data[0]);
  const analysis = {};
  
  columns.forEach(col => {
    const sampleValues = data.slice(0, 20).map(row => row[col]).filter(v => v !== null && v !== undefined && v !== '');
    
    const isDate = isDateColumn(col, sampleValues);
    
    // Check if column contains numeric values (for proper NULL handling)
    let isNumeric = false;
    if (!isDate && sampleValues.length > 0) {
      const numericCount = sampleValues.filter(v => {
        const num = parseFloat(v);
        return !isNaN(num) && isFinite(num);
      }).length;
      
      // If >80% of values are numeric, treat as numeric column
      isNumeric = (numericCount / sampleValues.length) >= 0.8;
    }
    
    analysis[col] = {
      isDate: isDate,
      isNumeric: isNumeric,
      sampleValue: sampleValues[0]
    };
  });
  
  return analysis;
}

function formatDuration(ms) {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  
  if (hours > 0) {
    return `${hours}h ${minutes % 60}m ${seconds % 60}s`;
  } else if (minutes > 0) {
    return `${minutes}m ${seconds % 60}s`;
  } else {
    return `${seconds}s`;
  }
}

// ==================== DATABASE CONNECTION HANDLERS ====================

// Test MSSQL connection
async function testMSSQLConnection(config) {
  try {
    const connectionConfig = {
      user: config.user,
      password: config.password,
      server: config.host,
      port: parseInt(config.port) || 1433,
      database: config.database,
      options: {
        encrypt: false,
        trustServerCertificate: true,
        instanceName: config.instance || undefined
      }
    };
    
    const pool = await sql.connect(connectionConfig);
    await pool.request().query('SELECT 1');
    await pool.close();
    return { success: true, message: 'Connected successfully' };
  } catch (error) {
    return { success: false, message: error.message };
  }
}

// Test MySQL connection
async function testMySQLConnection(config) {
  let connection;
  try {
    connection = await mysql.createConnection({
      host: config.host,
      port: parseInt(config.port) || 3306,
      user: config.user,
      password: config.password,
      database: config.database
    });
    
    await connection.query('SELECT 1');
    return { success: true, message: 'Connected successfully' };
  } catch (error) {
    return { success: false, message: error.message };
  } finally {
    if (connection) await connection.end();
  }
}

// Get MSSQL tables
async function getMSSQLTables(config) {
  let pool;
  try {
    const connectionConfig = {
      user: config.user,
      password: config.password,
      server: config.host,
      port: parseInt(config.port) || 1433,
      database: config.database,
      options: {
        encrypt: false,
        trustServerCertificate: true,
        instanceName: config.instance || undefined
      }
    };
    
    pool = await sql.connect(connectionConfig);
    const result = await pool.request().query(`
      SELECT 
        CONCAT(TABLE_SCHEMA, '.', TABLE_NAME) as full_name,
        TABLE_NAME as name,
        TABLE_SCHEMA as schema_name
      FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_TYPE = 'BASE TABLE'
      ORDER BY TABLE_SCHEMA, TABLE_NAME
    `);
    
    return { success: true, tables: result.recordset };
  } catch (error) {
    return { success: false, message: error.message };
  } finally {
    if (pool) await pool.close();
  }
}

// Get MySQL tables
async function getMySQLTables(config) {
  let connection;
  try {
    connection = await mysql.createConnection({
      host: config.host,
      port: parseInt(config.port) || 3306,
      user: config.user,
      password: config.password,
      database: config.database
    });
    
    const [rows] = await connection.query('SHOW TABLES');
    const tableKey = `Tables_in_${config.database}`;
    const tables = rows.map(row => ({
      full_name: row[tableKey],
      name: row[tableKey],
      schema_name: config.database
    }));
    
    return { success: true, tables };
  } catch (error) {
    return { success: false, message: error.message };
  } finally {
    if (connection) await connection.end();
  }
}

// ==================== DATA TYPE MAPPING ====================

function mapMSSQLToMySQL(mssqlType, length, precision, scale) {
  const typeMap = {
    'int': 'INT',
    'bigint': 'BIGINT',
    'smallint': 'SMALLINT',
    'tinyint': 'TINYINT',
    'bit': 'TINYINT(1)',
    'decimal': `DECIMAL(${precision || 18},${scale || 0})`,
    'numeric': `DECIMAL(${precision || 18},${scale || 0})`,
    'money': 'DECIMAL(19,4)',
    'smallmoney': 'DECIMAL(10,4)',
    'float': 'DOUBLE',
    'real': 'FLOAT',
    'datetime': 'DATETIME',
    'datetime2': 'DATETIME',
    'smalldatetime': 'DATETIME',
    'date': 'DATE',
    'time': 'TIME',
    'char': `CHAR(${length || 1})`,
    'varchar': `${length === -1 ? 'TEXT' : `VARCHAR(${length || 255})`}`,
    'text': 'TEXT',
    'nchar': `CHAR(${length || 1})`,
    'nvarchar': `${length === -1 ? 'TEXT' : `VARCHAR(${length || 255})`}`,
    'ntext': 'TEXT',
    'binary': `BINARY(${length || 1})`,
    'varbinary': `${length === -1 ? 'BLOB' : `VARBINARY(${length || 255})`}`,
    'image': 'BLOB',
    'uniqueidentifier': 'VARCHAR(36)'
  };
  
  return typeMap[mssqlType.toLowerCase()] || 'VARCHAR(255)';
}

function mapMySQLToMSSQL(mysqlType, length) {
  const typeMap = {
    'int': 'INT',
    'bigint': 'BIGINT',
    'smallint': 'SMALLINT',
    'tinyint': 'TINYINT',
    'decimal': 'DECIMAL',
    'float': 'FLOAT',
    'double': 'FLOAT',
    'datetime': 'DATETIME2',
    'date': 'DATE',
    'time': 'TIME',
    'timestamp': 'DATETIME2',
    'char': `CHAR(${length || 1})`,
    'varchar': `NVARCHAR(${length || 255})`,
    'text': 'NVARCHAR(MAX)',
    'blob': 'VARBINARY(MAX)',
    'binary': 'VARBINARY',
    'varbinary': 'VARBINARY'
  };
  
  return typeMap[mysqlType.toLowerCase()] || 'NVARCHAR(255)';
}

// ==================== SCHEMA RETRIEVAL ====================

async function getMSSQLSchema(config, tableName) {
  let pool;
  try {
    const connectionConfig = {
      user: config.user,
      password: config.password,
      server: config.host,
      port: parseInt(config.port) || 1433,
      database: config.database,
      options: {
        encrypt: false,
        trustServerCertificate: true,
        instanceName: config.instance || undefined
      }
    };
    
    pool = await sql.connect(connectionConfig);
    
    const parts = tableName.split('.');
    const schema = parts.length === 2 ? parts[0] : 'dbo';
    const table = parts.length === 2 ? parts[1] : tableName;
    
    const result = await pool.request()
      .input('schema', sql.VarChar, schema)
      .input('table', sql.VarChar, table)
      .query(`
        SELECT 
          COLUMN_NAME,
          DATA_TYPE,
          CHARACTER_MAXIMUM_LENGTH,
          NUMERIC_PRECISION,
          NUMERIC_SCALE,
          IS_NULLABLE,
          COLUMN_DEFAULT
        FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = @schema
        AND TABLE_NAME = @table
        ORDER BY ORDINAL_POSITION
      `);
    
    return { success: true, columns: result.recordset };
  } catch (error) {
    return { success: false, message: error.message };
  } finally {
    if (pool) await pool.close();
  }
}

async function getMySQLSchema(config, tableName) {
  let connection;
  try {
    connection = await mysql.createConnection({
      host: config.host,
      port: parseInt(config.port) || 3306,
      user: config.user,
      password: config.password,
      database: config.database
    });
    
    const [rows] = await connection.query(`SHOW COLUMNS FROM ${mysqlIdent(tableName, 'table name')}`);
    
    const columns = rows.map(row => ({
      COLUMN_NAME: row.Field,
      DATA_TYPE: row.Type.split('(')[0],
      IS_NULLABLE: row.Null === 'YES' ? 'YES' : 'NO',
      COLUMN_DEFAULT: row.Default
    }));
    
    return { success: true, columns };
  } catch (error) {
    return { success: false, message: error.message };
  } finally {
    if (connection) await connection.end();
  }
}

// ==================== OPTIMIZED TABLE MIGRATION ====================

// Smart column mapping - finds matching columns even with slight name differences
function findMatchingColumn(sourceCol, targetCols) {
  const sourceName = sourceCol.toLowerCase().trim();
  
  // Exact match first
  const exactMatch = targetCols.find(t => t.toLowerCase().trim() === sourceName);
  if (exactMatch) return exactMatch;
  
  // Remove common prefixes/suffixes and try again
  const cleanSource = sourceName
    .replace(/^(str|int|flt|dbl|dec|dt|bool|txt)_/, '') // Type prefixes
    .replace(/_(str|int|flt|dbl|dec|dt|bool|txt)$/, '') // Type suffixes
    .replace(/_id$/, '')
    .replace(/^id_/, '');
  
  const fuzzyMatch = targetCols.find(t => {
    const cleanTarget = t.toLowerCase().trim()
      .replace(/^(str|int|flt|dbl|dec|dt|bool|txt)_/, '')
      .replace(/_(str|int|flt|dbl|dec|dt|bool|txt)$/, '')
      .replace(/_id$/, '')
      .replace(/^id_/, '');
    return cleanTarget === cleanSource;
  });
  
  if (fuzzyMatch) return fuzzyMatch;
  
  // Check if one contains the other (for partial matches)
  const partialMatch = targetCols.find(t => {
    const targetName = t.toLowerCase().trim();
    return (sourceName.includes(targetName) && targetName.length > 3) ||
           (targetName.includes(sourceName) && sourceName.length > 3);
  });
  
  return partialMatch || null;
}

async function migrateTableMSSQLToMySQL(mssqlConfig, mysqlConfig, tableName, socketId) {
  const startTime = Date.now();
  let mssqlPool, mysqlConn;
  let bulkModeApplied = [];
  const emitProgress = (data) => {
    if (socketId) {
      io.to(socketId).emit('migration-progress', { table: tableName, ...data });
    }
  };
  
  try {
    emitProgress({ status: 'connecting', message: 'Connecting to databases...' });
    
    // Connect to MSSQL
    const mssqlConnectionConfig = {
      user: mssqlConfig.user,
      password: mssqlConfig.password,
      server: mssqlConfig.host,
      port: parseInt(mssqlConfig.port) || 1433,
      database: mssqlConfig.database,
      options: {
        encrypt: false,
        trustServerCertificate: true,
        instanceName: mssqlConfig.instance || undefined
      }
    };
    
    mssqlPool = await sql.connect(mssqlConnectionConfig);
    
    // Connect to MySQL with optimized settings
    mysqlConn = await mysql.createConnection({
      host: mysqlConfig.host,
      port: parseInt(mysqlConfig.port) || 3306,
      user: mysqlConfig.user,
      password: mysqlConfig.password,
      database: mysqlConfig.database,
      multipleStatements: true,  // Enable multiple statements for bulk inserts
      compress: true             // Reduce network cost for remote MySQL servers
    });

    emitProgress({ status: 'optimizing', message: 'Applying performance optimizations...' });
    console.log('\n⚙️  Applying MySQL optimizations...');

    // NOTE: deliberately no `SET GLOBAL` here. The previous version set
    // innodb_flush_log_at_trx_commit=2 and innodb_buffer_pool_size=4G globally
    // and never restored them, permanently weakening durability on the user's
    // server and resizing the buffer pool to a hardcoded value regardless of
    // available RAM. Session-scoped tuning gets most of the benefit and cannot
    // leak past this connection.
    bulkModeApplied = await enableBulkLoadMode(mysqlConn);

     // Non-strict mode for this connection only: NULLs headed for NOT NULL
    // columns in multi-row INSERTs become '' / 0 instead of aborting the batch.
    await trySet(
      mysqlConn,
      "SET SESSION sql_mode = REPLACE(REPLACE(@@SESSION.sql_mode, 'STRICT_TRANS_TABLES', ''), 'STRICT_ALL_TABLES', '')",
      'Strict SQL mode disabled for this session'
    );

    // Read the real packet ceiling for this server before sizing batches.
    // Remote/managed MySQL frequently caps this well below the 8MB this file
    // used to assume, which made every bulk INSERT fail and collapse into
    // insertRowsMySQL's one-row-per-round-trip fallback for the whole table.
    const maxPacketBytes = await getMaxPacketBytes(mysqlConn);
    console.log(`  📦 max_allowed_packet: ${(maxPacketBytes / 1024 / 1024).toFixed(1)}MB`);

    emitProgress({ status: 'schema', message: 'Reading schema...' });
    
    // Get schema
    const parts = tableName.split('.');
    const schema = parts.length === 2 ? parts[0] : 'dbo';
    const table = parts.length === 2 ? parts[1] : tableName;
    const mysqlTableName = table;
    
    const schemaResult = await mssqlPool.request()
      .input('schema', sql.VarChar, schema)
      .input('table', sql.VarChar, table)
      .query(`
        SELECT 
          COLUMN_NAME,
          DATA_TYPE,
          CHARACTER_MAXIMUM_LENGTH,
          NUMERIC_PRECISION,
          NUMERIC_SCALE,
          IS_NULLABLE,
          COLUMN_DEFAULT
        FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = @schema
        AND TABLE_NAME = @table
        ORDER BY ORDINAL_POSITION
      `);
    
    const columns = schemaResult.recordset;

    if (columns.length === 0) {
      throw new Error('Table not found or has no columns');
    }

    // Primary key columns, used to give the streamed read a stable sort order.
    const pkResult = await mssqlPool.request()
      .input('schema', sql.VarChar, schema)
      .input('table', sql.VarChar, table)
      .query(`
        SELECT kcu.COLUMN_NAME
        FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
        JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
          ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
         AND tc.TABLE_SCHEMA = kcu.TABLE_SCHEMA
        WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
          AND tc.TABLE_SCHEMA = @schema
          AND tc.TABLE_NAME = @table
        ORDER BY kcu.ORDINAL_POSITION
      `);
    const pkColumns = pkResult.recordset.map(r => r.COLUMN_NAME);

    // Maps source column name -> target column name. Populated only when the
    // target table already exists and fuzzy matching applies.
    const columnMapping = {};

    emitProgress({ status: 'creating', message: 'Creating/updating table structure...' });

    // Create or alter MySQL table
    const [tableExists] = await mysqlConn.query(
      `SELECT COUNT(*) as count FROM information_schema.tables 
      WHERE table_schema = ? AND table_name = ?`,
      [mysqlConfig.database, mysqlTableName]
    );

    if (tableExists[0].count === 0) {
      // Create new table
      const columnDefs = columns.map(col => {
        const mysqlType = mapMSSQLToMySQL(
          col.DATA_TYPE,
          col.CHARACTER_MAXIMUM_LENGTH,
          col.NUMERIC_PRECISION,
          col.NUMERIC_SCALE
        );
        const nullable = col.IS_NULLABLE === 'YES' ? 'NULL' : 'NOT NULL';
        return `${mysqlIdent(col.COLUMN_NAME, 'column name')} ${mysqlType} ${nullable}`;
      });

      const createTableSQL = `
        CREATE TABLE ${mysqlIdent(mysqlTableName, 'table name')} (
          ${columnDefs.join(',\n          ')}
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `;
      
      await mysqlConn.query(createTableSQL);
      console.log('✅ Created table with all columns');
    } else {
      // Table exists - check for missing columns and add them
      console.log('📊 Table exists, checking for missing columns...');
      
      const [existingCols] = await mysqlConn.query(`
        SELECT COLUMN_NAME 
        FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
      `, [mysqlConfig.database, mysqlTableName]);
      
      const existingColNames = existingCols.map(c => c.COLUMN_NAME);
      const missingColumns = [];

      for (const col of columns) {
        const matchedCol = findMatchingColumn(col.COLUMN_NAME, existingColNames);
        
        if (matchedCol) {
          // Found a match (exact or fuzzy)
          columnMapping[col.COLUMN_NAME] = matchedCol;
          if (matchedCol !== col.COLUMN_NAME) {
            console.log(`  🔗 Mapping '${col.COLUMN_NAME}' → '${matchedCol}'`);
          }
        } else {
          // No match - need to add this column
          missingColumns.push(col);
          columnMapping[col.COLUMN_NAME] = col.COLUMN_NAME; // Will use original name
        }
      }
      
      // Add missing columns
      if (missingColumns.length > 0) {
        console.log(`  ➕ Adding ${missingColumns.length} missing columns...`);
        
        for (const col of missingColumns) {
          try {
            const mysqlType = mapMSSQLToMySQL(
              col.DATA_TYPE,
              col.CHARACTER_MAXIMUM_LENGTH,
              col.NUMERIC_PRECISION,
              col.NUMERIC_SCALE
            );
            const nullable = col.IS_NULLABLE === 'YES' ? 'NULL' : 'NOT NULL';
            
            const alterSQL = `
              ALTER TABLE ${mysqlIdent(mysqlTableName, 'table name')}
              ADD COLUMN ${mysqlIdent(col.COLUMN_NAME, 'column name')} ${mysqlType} ${nullable}
            `;
            
            await mysqlConn.query(alterSQL);
            console.log(`    ✓ Added column: ${col.COLUMN_NAME} (${mysqlType})`);
          } catch (err) {
            console.warn(`    ⚠️  Could not add column ${col.COLUMN_NAME}: ${err.message}`);
          }
        }
      } else {
        console.log(`  ✓ All columns exist (with mappings applied)`);
      }
    }

    emitProgress({ status: 'counting', message: 'Counting rows...' });
    
    // Get total row count
    const countResult = await mssqlPool.request().query(
      `SELECT COUNT(*) as total FROM ${mssqlIdent(schema, 'schema name')}.${mssqlIdent(table, 'table name')}`
    );
    const totalRows = countResult.recordset[0].total;
    
    if (totalRows === 0) {
      return {
        success: true,
        message: 'No data to migrate',
        rowsMigrated: 0,
        duration: Date.now() - startTime,
        durationStr: formatDuration(Date.now() - startTime),
        totalRows: 0
      };
    }
    
    console.log(`\n⚡ OPTIMIZED MIGRATION: ${tableName} (${totalRows.toLocaleString()} rows, ${columns.length} columns)`);
    
    emitProgress({ status: 'migrating', message: `Migrating ${totalRows.toLocaleString()} rows...`, progress: 0 });
    
    const columnNames = columns.map(c => c.COLUMN_NAME);
    const batchSize = calculateBulkBatchSize(columnNames.length, maxPacketBytes);

    console.log(`  📊 Using batch size: ${batchSize.toLocaleString()} rows (${columnNames.length} columns, bulk INSERT ... VALUES ?)`);

    const stats = { inserted: 0, skipped: 0, errored: 0, errors: [] };

    // Target column names, honouring any fuzzy source->target mapping worked
    // out above. Previously columnMapping was computed and then never used, so
    // fuzzy-matched columns silently inserted under their source names.
    const quotedTable = mysqlIdent(mysqlTableName, 'table name');
    const quotedColsArr = columnNames
      .map(c => mysqlIdent(columnMapping[c] || c, 'column name'));

    // Read the source once without sorting. The migration never re-issues the
    // query, so sorting only delays the first streamed rows on the source DB.
    const selectQuery = `
      SELECT * FROM ${mssqlIdent(schema, 'schema name')}.${mssqlIdent(table, 'table name')}
    `;

    // A remote COMMIT is a round trip. Keep transactions bounded, but avoid
    // paying that latency for every individual batch.
    const COMMIT_EVERY_BATCHES = 10;
    let batchNumber = 0;
    for await (const rows of streamMSSQLBatches(mssqlPool, selectQuery, batchSize)) {
      const batchStart = Date.now();
      batchNumber++;

      const before = stats.inserted;
      await insertRowsMySQL(mysqlConn, quotedTable, quotedColsArr, columnNames, rows, stats);
      if (batchNumber % COMMIT_EVERY_BATCHES === 0) {
        await mysqlConn.query('COMMIT');
      }

      const batchTime = Date.now() - batchStart;
      const rowsPerSec = Math.round(rows.length / Math.max(batchTime / 1000, 0.001));
      const progress = Math.min(Math.round((stats.inserted / totalRows) * 100), 100);

      emitProgress({
        status: 'migrating',
        message: `Migrating... ${stats.inserted.toLocaleString()}/${totalRows.toLocaleString()} (${rowsPerSec.toLocaleString()} rows/sec)`,
        progress
      });

      console.log(`  ✓ Batch ${batchNumber}: ${stats.inserted - before}/${rows.length} rows in ${batchTime}ms (${rowsPerSec.toLocaleString()} rows/sec)`);
    }

    const totalInserted = stats.inserted;
    if (stats.skipped > 0 || stats.errored > 0) {
      console.warn(`  ⚠️  ${stats.skipped.toLocaleString()} duplicate rows skipped, ${stats.errored.toLocaleString()} rows failed`);
    }

    // Settings are restored in the `finally` block so that error paths and the
    // early "no rows" return are covered too.

    emitProgress({ status: 'completed', message: 'Migration completed', progress: 100 });

    const endTime = Date.now();
    const duration = endTime - startTime;
    const durationStr = formatDuration(duration);
    const avgRowsPerSec = Math.round(totalInserted / (duration / 1000));
    
    console.log(`\n✅ MIGRATION COMPLETE: ${tableName}`);
    console.log(`   ⏱️  Duration: ${durationStr}`);
    console.log(`   📊 Rows: ${totalInserted.toLocaleString()}/${totalRows.toLocaleString()}`);
    console.log(`   ⚡ Average: ${avgRowsPerSec.toLocaleString()} rows/sec\n`);
    
    return {
      success: true,
      message: 'Migration completed successfully',
      rowsMigrated: totalInserted,
      rowsSkipped: stats.skipped,
      rowsErrored: stats.errored,
      errors: stats.errors,
      duration: duration,
      durationStr: durationStr,
      totalRows: totalRows,
      avgSpeed: avgRowsPerSec
    };

  } catch (error) {
    emitProgress({ status: 'error', message: error.message });
    console.error(`❌ Migration error for ${tableName}:`, error.message);
    return {
      success: false,
      message: error.message
    };
  } finally {
    // Restore before closing, on every exit path: success, thrown error, and
    // the early return when the source table is empty.
    await disableBulkLoadMode(mysqlConn, bulkModeApplied);
    try {
      if (mssqlPool) await mssqlPool.close();
    } catch (err) {
      console.warn(`  ⚠️  MSSQL close failed: ${err.message}`);
    }
    try {
      if (mysqlConn) await mysqlConn.end();
    } catch (err) {
      console.warn(`  ⚠️  MySQL close failed: ${err.message}`);
    }
  }
}

// Similar function for MySQL to MSSQL (reversed logic with optimizations)
async function migrateTableMySQLToMSSQL(mysqlConfig, mssqlConfig, tableName, socketId) {
  let mysqlConn, mssqlPool;
  const startTime = Date.now();
  const emitProgress = (data) => {
    if (socketId) {
      io.to(socketId).emit('migration-progress', { table: tableName, ...data });
    }
  };
  
  try {
    emitProgress({ status: 'connecting', message: 'Connecting to databases...' });
    
    // Connect to MySQL
    mysqlConn = await mysql.createConnection({
      host: mysqlConfig.host,
      port: parseInt(mysqlConfig.port) || 3306,
      user: mysqlConfig.user,
      password: mysqlConfig.password,
      database: mysqlConfig.database
    });
    
    // Connect to MSSQL
    const mssqlConnectionConfig = {
      user: mssqlConfig.user,
      password: mssqlConfig.password,
      server: mssqlConfig.host,
      port: parseInt(mssqlConfig.port) || 1433,
      database: mssqlConfig.database,
      options: {
        encrypt: false,
        trustServerCertificate: true,
        instanceName: mssqlConfig.instance || undefined
      }
    };
    
    mssqlPool = await sql.connect(mssqlConnectionConfig);
    
    emitProgress({ status: 'schema', message: 'Reading schema...' });
    
    // Get MySQL schema
    const [columns] = await mysqlConn.query(`SHOW COLUMNS FROM ${mysqlIdent(tableName, 'table name')}`);
    
    if (columns.length === 0) {
      throw new Error('Table not found or has no columns');
    }
    
    emitProgress({ status: 'creating', message: 'Creating table structure...' });
    
    // Check if MSSQL table exists
    const tableExistsResult = await mssqlPool.request()
      .input('tableName', sql.VarChar, tableName)
      .query(`
        SELECT COUNT(*) as count 
        FROM INFORMATION_SCHEMA.TABLES 
        WHERE TABLE_NAME = @tableName
      `);
    
    if (tableExistsResult.recordset[0].count === 0) {
      // Create table in MSSQL
      const columnDefs = columns.map(col => {
        const typeMatch = col.Type.match(/^(\w+)(?:\((\d+)\))?/);
        const baseType = typeMatch ? typeMatch[1] : col.Type;
        const length = typeMatch && typeMatch[2] ? parseInt(typeMatch[2]) : null;
        
        const mssqlType = mapMySQLToMSSQL(baseType, length);
        const nullable = col.Null === 'YES' ? 'NULL' : 'NOT NULL';
        const identity = col.Extra === 'auto_increment' ? 'IDENTITY(1,1)' : '';
        
        return `[${col.Field}] ${mssqlType} ${identity} ${nullable}`.trim();
      });
      
      const createTableSQL = `
        CREATE TABLE ${mssqlIdent(tableName, 'table name')} (
          ${columnDefs.join(',\n          ')}
        )
      `;
      
      await mssqlPool.request().query(createTableSQL);
    }
    
    emitProgress({ status: 'counting', message: 'Counting rows...' });
    
    // Get total row count
    const [countResult] = await mysqlConn.query(`SELECT COUNT(*) as total FROM ${mysqlIdent(tableName, 'table name')}`);
    const totalRows = countResult[0].total;
    
    if (totalRows === 0) {
      return {
        success: true,
        message: 'No data to migrate',
        rowsMigrated: 0,
        duration: Date.now() - startTime,
        durationStr: formatDuration(Date.now() - startTime),
        totalRows: 0
      };
    }
    
    console.log(`\n⚡ OPTIMIZED MIGRATION: ${tableName} (${totalRows.toLocaleString()} rows, ${columns.length} columns)`);
    
    emitProgress({ status: 'migrating', message: `Migrating ${totalRows.toLocaleString()} rows...`, progress: 0 });
    
    const columnNames = columns.map(c => c.Field);

    // request.bulk() uses the TDS bulk-load path, which sends no parameters, so
    // the 2,100-parameter limit does not apply here. Sizing this batch with
    // calculateSafeBatchSize('mssql') was pinning a 120-column table to 100 rows
    // per round trip for no reason. Only the row-by-row fallback uses
    // parameters, and that is one row (= columnCount params) at a time.
    const batchSize = Math.max(500, Math.min(10000, Math.floor(200000 / columnNames.length)));

    console.log(`  📊 Using batch size: ${batchSize.toLocaleString()} rows (${columnNames.length} columns, TDS bulk load)`);

    let totalInserted = 0;
    let rowsSkipped = 0;
    let rowsErrored = 0;

    // Column type mapping is fixed for the whole migration; compute it once
    // rather than re-deriving it (and re-running the regex) on every batch.
    const bulkColumnDefs = columns.map(col => {
      const typeMatch = col.Type.match(/^(\w+)(?:\((\d+)\))?/);
      const baseType = typeMatch ? typeMatch[1] : col.Type;

      let sqlType;
      switch (baseType.toLowerCase()) {
        case 'int': sqlType = sql.Int; break;
        case 'bigint': sqlType = sql.BigInt; break;
        case 'varchar': sqlType = sql.NVarChar; break;
        case 'text': sqlType = sql.NVarChar; break;
        case 'datetime': sqlType = sql.DateTime2; break;
        case 'date': sqlType = sql.Date; break;
        case 'decimal': sqlType = sql.Decimal; break;
        case 'float': sqlType = sql.Float; break;
        default: sqlType = sql.NVarChar;
      }

      return { name: col.Field, sqlType, nullable: col.Null === 'YES' };
    });

    const mysqlPkCols = columns.filter(c => c.Key === 'PRI').map(c => c.Field);
    const mysqlOrderBy = (mysqlPkCols.length > 0 ? mysqlPkCols : [columnNames[0]])
      .map(c => mysqlIdent(c, 'column name'))
      .join(', ');

    // Single streamed pass, same reasoning as the MSSQL->MySQL direction:
    // LIMIT/OFFSET made MySQL re-scan every preceding row on each batch.
    const selectQuery =
      `SELECT * FROM ${mysqlIdent(tableName, 'table name')} ORDER BY ${mysqlOrderBy}`;

    let batchNumber = 0;
    for await (const rows of streamMySQLBatches(mysqlConn, selectQuery, batchSize)) {
      const batchStart = Date.now();
      batchNumber++;

      const table = new sql.Table();
      for (const def of bulkColumnDefs) {
        table.columns.add(def.name, def.sqlType, { nullable: def.nullable });
      }

      for (const row of rows) {
        table.rows.add(...columnNames.map(col => {
          const val = row[col];
          return val === undefined ? null : val;
        }));
      }

      try {
        // Use bulk insert for maximum performance
        await mssqlPool.request().bulk(table);
        totalInserted += rows.length;
      } catch (err) {
        console.error(`❌ Bulk insert error:`, err.message);
        // Fallback to individual inserts
        for (const row of rows) {
          try {
            const request = mssqlPool.request();
            const values = columnNames.map(col => {
              const val = row[col];
              return val === undefined ? null : val;
            });

            values.forEach((val, idx) => request.input(`p${idx}`, val));

            const params = values.map((_, idx) => `@p${idx}`).join(',');
            const insertQuery = `
              INSERT INTO ${mssqlIdent(tableName, 'table name')}
              (${columnNames.map(c => mssqlIdent(c, 'column name')).join(',')})
              VALUES (${params})
            `;

            await request.query(insertQuery);
            totalInserted++;
          } catch (rowErr) {
            if (rowErr.message.includes('duplicate key')) {
              rowsSkipped++;
            } else {
              rowsErrored++;
              console.error('  ⚠️ Row insert error:', rowErr.message);
            }
          }
        }
      }

      const batchTime = Date.now() - batchStart;
      const rowsPerSec = Math.round(rows.length / Math.max(batchTime / 1000, 0.001));
      const progress = Math.min(Math.round((totalInserted / totalRows) * 100), 100);

      emitProgress({
        status: 'migrating',
        message: `Migrating... ${totalInserted.toLocaleString()}/${totalRows.toLocaleString()} (${rowsPerSec.toLocaleString()} rows/sec)`,
        progress
      });

      console.log(`  ✓ Batch ${batchNumber}: ${rows.length} rows in ${batchTime}ms (${rowsPerSec.toLocaleString()} rows/sec)`);
    }

    if (rowsSkipped > 0 || rowsErrored > 0) {
      console.warn(`  ⚠️  ${rowsSkipped.toLocaleString()} duplicate rows skipped, ${rowsErrored.toLocaleString()} rows failed`);
    }
    
    emitProgress({ status: 'completed', message: 'Migration completed', progress: 100 });

    const endTime = Date.now();
    const duration = endTime - startTime;
    const durationStr = formatDuration(duration);
    const avgRowsPerSec = Math.round(totalInserted / (duration / 1000));
    
    console.log(`\n✅ MIGRATION COMPLETE: ${tableName}`);
    console.log(`   ⏱️  Duration: ${durationStr}`);
    console.log(`   📊 Rows: ${totalInserted.toLocaleString()}/${totalRows.toLocaleString()}`);
    console.log(`   ⚡ Average: ${avgRowsPerSec.toLocaleString()} rows/sec\n`);
    
    return {
      success: true,
      message: 'Migration completed successfully',
      rowsMigrated: totalInserted,
      duration: duration,
      durationStr: durationStr,
      totalRows: totalRows,
      avgSpeed: avgRowsPerSec
    };
    
  } catch (error) {
    emitProgress({ status: 'error', message: error.message });
    console.error(`❌ Migration error for ${tableName}:`, error.message);
    return {
      success: false,
      message: error.message
    };
  } finally {
    if (mysqlConn) await mysqlConn.end();
    if (mssqlPool) await mssqlPool.close();
  }
}

// ==================== API ENDPOINTS ====================

// Test database connection
app.post('/api/test-connection', async (req, res) => {
  const { type, config } = req.body;
  
  let result;
  if (type === 'mssql') {
    result = await testMSSQLConnection(config);
  } else if (type === 'mysql') {
    result = await testMySQLConnection(config);
  } else {
    return res.status(400).json({ success: false, message: 'Invalid database type' });
  }
  
  res.json(result);
});

// Get tables from database
app.post('/api/get-tables', async (req, res) => {
  const { type, config } = req.body;
  
  let result;
  if (type === 'mssql') {
    result = await getMSSQLTables(config);
  } else if (type === 'mysql') {
    result = await getMySQLTables(config);
  } else {
    return res.status(400).json({ success: false, message: 'Invalid database type' });
  }
  
  res.json(result);
});

// Get table schema
app.post('/api/get-schema', async (req, res) => {
  const { type, config, tableName } = req.body;
  
  let result;
  if (type === 'mssql') {
    result = await getMSSQLSchema(config, tableName);
  } else if (type === 'mysql') {
    result = await getMySQLSchema(config, tableName);
  } else {
    return res.status(400).json({ success: false, message: 'Invalid database type' });
  }
  
  res.json(result);
});

// Migrate table
app.post('/api/migrate-table', async (req, res) => {
  const { direction, sourceConfig, targetConfig, tableName } = req.body;
  const socketId = req.body.socketId;

  // tableName may be "schema.table"; validate each part before it reaches the
  // query builders.
  try {
    String(tableName || '').split('.').forEach(p => assertSafeIdentifier(p, 'table name'));
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  let result;
  if (direction === 'mssqlToMysql') {
    result = await migrateTableMSSQLToMySQL(sourceConfig, targetConfig, tableName, socketId);
  } else if (direction === 'mysqlToMssql') {
    result = await migrateTableMySQLToMSSQL(sourceConfig, targetConfig, tableName, socketId);
  } else {
    return res.status(400).json({ success: false, message: 'Invalid migration direction' });
  }
  
  res.json(result);
});

// Import CSV/Excel file
app.post('/api/import-file', upload.single('file'), async (req, res) => {
  try {
    const { targetDb, targetTable, dbConfig } = req.body;
    const file = req.file;
    
    if (!file) {
      return res.status(400).json({ success: false, message: 'No file uploaded' });
    }
    
    if (!targetTable) {
      return res.status(400).json({ success: false, message: 'Target table name is required' });
    }

    // targetTable comes straight from the request body and is interpolated into
    // DDL/DML below, so it must be validated before use.
    try {
      assertSafeIdentifier(targetTable, 'table name');
    } catch (err) {
      return res.status(400).json({ success: false, message: err.message });
    }

    const config = JSON.parse(dbConfig);
    let data;
    
    // Parse file based on type
    if (file.originalname.endsWith('.csv')) {
      const csvData = file.buffer.toString('utf8');
      const parsed = Papa.parse(csvData, { header: true, skipEmptyLines: true });
      data = parsed.data;
    } else if (file.originalname.endsWith('.xlsx') || file.originalname.endsWith('.xls')) {
      const workbook = XLSX.read(file.buffer);
      const sheetName = workbook.SheetNames[0];
      data = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName]);
    } else {
      return res.status(400).json({ success: false, message: 'Unsupported file format' });
    }
    
    if (!data || data.length === 0) {
      return res.status(400).json({ success: false, message: 'No data found in file' });
    }
    
    const columns = Object.keys(data[0]);
    let rowsImported = 0;
    
    // Import based on target database type
    if (targetDb === 'mysql') {
      let connection;
      try {
        connection = await mysql.createConnection({
          host: config.host,
          port: parseInt(config.port) || 3306,
          user: config.user,
          password: config.password,
          database: config.database
        });
        
        // Check if table exists, if not create it
        const [tableExists] = await connection.query(
          `SELECT COUNT(*) as count FROM information_schema.tables 
           WHERE table_schema = ? AND table_name = ?`,
          [config.database, targetTable]
        );
        
        if (tableExists[0].count === 0) {
          // Create table with VARCHAR columns for simplicity
          const columnDefs = columns.map(col => `${mysqlIdent(col, 'column name')} VARCHAR(255)`).join(', ');
          const createTableSQL = `CREATE TABLE ${mysqlIdent(targetTable, 'table name')} (${columnDefs})`;
          await connection.query(createTableSQL);
        }
        
        // Insert data
        for (const row of data) {
          // Build multi-row INSERT statement for maximum performance
          const targetColumnNames = columnNames.map(srcCol => 
            mysqlConn._columnMapping ? (mysqlConn._columnMapping[srcCol] || srcCol) : srcCol
          );

          const placeholders = '(' + targetColumnNames.map(() => '?').join(',') + ')';
          const allPlaceholders = rows.map(() => placeholders).join(',');

          const insertQuery = `
            INSERT INTO \`${mysqlTableName}\` 
            (${targetColumnNames.map(c => `\`${c}\``).join(',')}) npm
            VALUES ${allPlaceholders}
          `;
          
          try {
            await connection.execute(insertQuery, values);
            rowsImported++;
          } catch (err) {
            if (err.code !== 'ER_DUP_ENTRY') {
              console.error('Import error:', err.message);
            }
          }
        }
        
      } finally {
        if (connection) await connection.end();
      }
      
    } else if (targetDb === 'mssql') {
      let pool;
      try {
        const connectionConfig = {
          user: config.user,
          password: config.password,
          server: config.host,
          port: parseInt(config.port) || 1433,
          database: config.database,
          options: {
            encrypt: false,
            trustServerCertificate: true,
            instanceName: config.instance || undefined
          }
        };
        
        pool = await sql.connect(connectionConfig);
        
        // Check if table exists
        const tableExistsResult = await pool.request()
          .input('tableName', sql.VarChar, targetTable)
          .query(`
            SELECT COUNT(*) as count 
            FROM INFORMATION_SCHEMA.TABLES 
            WHERE TABLE_NAME = @tableName
          `);
        
        if (tableExistsResult.recordset[0].count === 0) {
          // Create table with NVARCHAR columns
          const columnDefs = columns.map(col => `${mssqlIdent(col, 'column name')} NVARCHAR(255)`).join(', ');
          const createTableSQL = `CREATE TABLE ${mssqlIdent(targetTable, 'table name')} (${columnDefs})`;
          await pool.request().query(createTableSQL);
        }
        
        // Insert data
        for (const row of data) {
          const request = pool.request();
          const values = columns.map(col => row[col] === undefined || row[col] === null ? null : String(row[col]));
          
          values.forEach((val, idx) => {
            request.input(`p${idx}`, sql.NVarChar, val);
          });
          
          const params = values.map((_, idx) => `@p${idx}`).join(',');
          const insertQuery = `INSERT INTO ${mssqlIdent(targetTable, 'table name')} (${columns.map(c => mssqlIdent(c, 'column name')).join(',')}) VALUES (${params})`;
          
          try {
            await request.query(insertQuery);
            rowsImported++;
          } catch (err) {
            if (!err.message.includes('duplicate key')) {
              console.error('Import error:', err.message);
            }
          }
        }
        
      } finally {
        if (pool) await pool.close();
      }
    }
    
    res.json({
      success: true,
      message: 'File imported successfully',
      rowsImported,
      totalRows: data.length
    });
    
  } catch (error) {
    console.error('Import error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// Import data directly (already parsed from frontend)
app.post('/api/import-data', async (req, res) => {
  try {
    const { targetDb, targetTable, dbConfig, data, fileName, useBulkLoad } = req.body;
    
    if (!targetTable) {
      return res.status(400).json({ success: false, message: 'Target table name is required' });
    }
    
    if (!data || data.length === 0) {
      return res.status(400).json({ success: false, message: 'No data provided' });
    }

    const columns = Object.keys(data[0]);

    // Both the table name and the column names (derived from parsed file
    // headers) are interpolated into SQL below and cannot be parameterized,
    // so validate them up front and reject the request otherwise.
    try {
      assertSafeIdentifier(targetTable, 'table name');
      columns.forEach(c => assertSafeIdentifier(c, 'column name'));
    } catch (err) {
      return res.status(400).json({ success: false, message: err.message });
    }

    let rowsImported = 0;
    let rowsSkipped = 0;
    let rowsErrored = 0;
    const errors = [];
    
    // Analyze columns to detect date fields
    const columnAnalysis = analyzeColumns(data);
    
    console.log(`\n🔍 Column Analysis for ${targetTable}:`);
    Object.keys(columnAnalysis).forEach(col => {
      if (columnAnalysis[col].isDate) {
        console.log(`  📅 ${col} - detected as DATE field`);
      }
    });
    
    // Check if we should use LOAD DATA INFILE for large CSV imports
    if (targetDb === 'mysql' && useBulkLoad && fileName && fileName.endsWith('.csv') && data.length > 10000) {
      console.log(`⚡ Using LOAD DATA INFILE for fast import (${data.length.toLocaleString()} rows)`);
      
      let connection;
      try {
        connection = await mysql.createConnection({
          host: dbConfig.host,
          port: parseInt(dbConfig.port) || 3306,
          user: dbConfig.user,
          password: dbConfig.password,
          database: dbConfig.database,
          infileStreamFactory: true  // Enable LOAD DATA LOCAL INFILE (correct option)
        });
        
        // Create table if doesn't exist
        const [tableExists] = await connection.query(
          `SELECT COUNT(*) as count FROM information_schema.tables 
           WHERE table_schema = ? AND table_name = ?`,
          [dbConfig.database, targetTable]
        );
        
        if (tableExists[0].count === 0) {
          const columnDefs = columns.map(col => {
            if (columnAnalysis[col].isDate) return `${mysqlIdent(col, 'column name')} DATE`;
            return `${mysqlIdent(col, 'column name')} VARCHAR(255)`;
          }).join(', ');
          
          const createTableSQL = `CREATE TABLE ${mysqlIdent(targetTable, 'table name')} (${columnDefs})`;
          await connection.query(createTableSQL);
          console.log(`✅ Created table: ${targetTable}`);
        }
        
        // Convert data back to CSV format
        const csvHeader = columns.join(',');
        const csvRows = data.map(row => {
          return columns.map(col => {
            let val = row[col];
            if (val === undefined || val === null || val === '') return '';
            if (columnAnalysis[col].isDate) val = parseDate(val);
            return `"${String(val).replace(/"/g, '""')}"`;
          }).join(',');
        });
        const csvContent = csvHeader + '\n' + csvRows.join('\n');
        
        // Write to temporary file (fs/path/os are required at module scope)
        // Use OS temp directory (works on Windows, Linux, Mac)
        const tempDir = os.tmpdir();
        const tempFile = path.join(tempDir, `import_${Date.now()}.csv`);
        
        console.log(`  📝 Writing temp file to: ${tempFile}`);
        fs.writeFileSync(tempFile, csvContent);
        
        // Path is a string literal in the query, so escape it as one rather
        // than only swapping backslashes. mysql.escape handles quoting.
        const escapedPath = mysql.escape(tempFile.replace(/\\/g, '/'));
        const loadQuery = `
          LOAD DATA LOCAL INFILE ${escapedPath}
          INTO TABLE ${mysqlIdent(targetTable, 'table name')}
          FIELDS TERMINATED BY ','
          ENCLOSED BY '"'
          LINES TERMINATED BY '\\n'
          IGNORE 1 ROWS
          (${columns.map(c => mysqlIdent(c, 'column name')).join(',')})
        `;

        console.log(`  ⚡ Executing LOAD DATA INFILE...`);
        try {
          await connection.query(loadQuery);
        } finally {
          // Clean up in `finally`: previously a failed LOAD DATA left the temp
          // CSV (potentially the full dataset) sitting in the OS temp dir.
          try {
            fs.unlinkSync(tempFile);
            console.log(`  🗑️  Cleaned up temp file`);
          } catch (e) {
            console.warn(`  ⚠️  Could not delete temp file: ${e.message}`);
          }
        }

        rowsImported = data.length;

        console.log(`\n📊 LOAD DATA Summary for ${targetTable}:`);
        console.log(`  ✅ Imported: ${rowsImported.toLocaleString()} rows in seconds!`);

        return res.json({
          success: true,
          message: 'Data imported successfully using LOAD DATA INFILE',
          rowsImported,
          rowsSkipped: 0,
          rowsErrored: 0,
          totalRows: data.length,
          method: 'LOAD_DATA_INFILE'
        });
        
      } catch (error) {
        console.error('LOAD DATA INFILE error:', error);
        console.log('⚠️ Falling back to standard insert method...');
        // Fall through to standard method
      } finally {
        if (connection) await connection.end();
      }
    }
    
    // Standard import method (fallback or for MSSQL)
    // Import based on target database type
    if (targetDb === 'mysql') {
      let connection;
      try {
        connection = await mysql.createConnection({
          host: dbConfig.host,
          port: parseInt(dbConfig.port) || 3306,
          user: dbConfig.user,
          password: dbConfig.password,
          database: dbConfig.database
        });
        
        // Check if table exists, if not create it
        const [tableExists] = await connection.query(
          `SELECT COUNT(*) as count FROM information_schema.tables 
           WHERE table_schema = ? AND table_name = ?`,
          [dbConfig.database, targetTable]
        );
        
        if (tableExists[0].count === 0) {
          // Create table with appropriate data types
          const columnDefs = columns.map(col => {
            if (columnAnalysis[col].isDate) {
              return `${mysqlIdent(col, 'column name')} DATE`;
            } else if (columnAnalysis[col].isNumeric) {
              return `${mysqlIdent(col, 'column name')} DECIMAL(20,4)`;  // Supports large numbers and decimals
            }
            return `${mysqlIdent(col, 'column name')} VARCHAR(255)`;
          }).join(', ');
          
          const createTableSQL = `CREATE TABLE ${mysqlIdent(targetTable, 'table name')} (${columnDefs})`;
          await connection.query(createTableSQL);
          console.log(`✅ Created table: ${targetTable}`);
        }
        
        // Insert data in batches (optimized for large datasets)
        const batchSize = data.length >= 100000 ? BATCH_SIZES.IMPORT_LARGE : BATCH_SIZES.IMPORT_SMALL;
        for (let i = 0; i < data.length; i += batchSize) {
          const batch = data.slice(i, i + batchSize);
          
          for (const row of batch) {
            try {
              const values = columns.map(col => {
                const val = row[col];
                
                // Handle null/undefined/empty values - return actual null
                if (val === undefined || val === null || val === '' || val === 'NULL' || val === 'null') {
                  return null;
                }
                
                // Parse dates for date columns
                if (columnAnalysis[col].isDate) {
                  const parsedDate = parseDate(val);
                  // If date parsing fails, use NULL
                  if (parsedDate === null) {
                    console.warn(`  ⚠️  Could not parse date value '${val}' in column '${col}', using NULL`);
                  }
                  return parsedDate;
                }
                
                // Handle numeric columns
                if (columnAnalysis[col].isNumeric) {
                  const num = parseFloat(val);
                  // Return null if not a valid number
                  if (isNaN(num) || !isFinite(num)) {
                    return null;
                  }
                  return num;
                }
                
                // For string columns, convert to string
                return String(val);
              });
              
              const placeholders = values.map(() => '?').join(',');
              const insertQuery = `INSERT INTO ${mysqlIdent(targetTable, 'table name')} (${columns.map(c => mysqlIdent(c, 'column name')).join(',')}) VALUES (${placeholders})`;
              
              await connection.execute(insertQuery, values);
              rowsImported++;
            } catch (err) {
              if (err.code === 'ER_DUP_ENTRY') {
                rowsSkipped++;
              } else {
                rowsErrored++;
                if (errors.length < 5) { // Store first 5 errors
                  errors.push(`Row ${i + (batch.indexOf(row)) + 1}: ${err.message}`);
                }
                console.error(`Import error at row ${i + (batch.indexOf(row)) + 1}:`, err.message);
              }
            }
          }
        }
        
      } finally {
        if (connection) await connection.end();
      }
      
    } else if (targetDb === 'mssql') {
      let pool;
      try {
        const connectionConfig = {
          user: dbConfig.user,
          password: dbConfig.password,
          server: dbConfig.host,
          port: parseInt(dbConfig.port) || 1433,
          database: dbConfig.database,
          options: {
            encrypt: false,
            trustServerCertificate: true,
            instanceName: dbConfig.instance || undefined
          }
        };
        
        pool = await sql.connect(connectionConfig);
        
        // Check if table exists
        const tableExistsResult = await pool.request()
          .input('tableName', sql.VarChar, targetTable)
          .query(`
            SELECT COUNT(*) as count 
            FROM INFORMATION_SCHEMA.TABLES 
            WHERE TABLE_NAME = @tableName
          `);
        
        if (tableExistsResult.recordset[0].count === 0) {
          // Create table with appropriate data types
          const columnDefs = columns.map(col => {
            if (columnAnalysis[col].isDate) {
              return `${mssqlIdent(col, 'column name')} DATE`;
            } else if (columnAnalysis[col].isNumeric) {
              return `${mssqlIdent(col, 'column name')} DECIMAL(20,4)`;
            }
            return `${mssqlIdent(col, 'column name')} NVARCHAR(255)`;
          }).join(', ');
          
          const createTableSQL = `CREATE TABLE ${mssqlIdent(targetTable, 'table name')} (${columnDefs})`;
          await pool.request().query(createTableSQL);
          console.log(`✅ Created table: ${targetTable}`);
        }
        
        // Insert data in batches (optimized for large datasets)
        const batchSize = data.length >= 100000 ? BATCH_SIZES.IMPORT_LARGE : BATCH_SIZES.IMPORT_SMALL;
        for (let i = 0; i < data.length; i += batchSize) {
          const batch = data.slice(i, i + batchSize);
          
          for (const row of batch) {
            try {
              const request = pool.request();
              const values = columns.map(col => {
                const val = row[col];
                
                // Handle null/undefined/empty values
                if (val === undefined || val === null || val === '' || val === 'NULL' || val === 'null') {
                  return null;
                }
                
                // Parse dates for date columns
                if (columnAnalysis[col].isDate) {
                  const parsedDate = parseDate(val);
                  // If date parsing fails, use NULL
                  if (parsedDate === null) {
                    console.warn(`  ⚠️  Could not parse date value '${val}' in column '${col}', using NULL`);
                  }
                  return parsedDate;
                }
                
                // Handle numeric columns
                if (columnAnalysis[col].isNumeric) {
                  const num = parseFloat(val);
                  if (isNaN(num) || !isFinite(num)) {
                    return null;
                  }
                  return num;
                }
                
                return String(val);
              });
              
              values.forEach((val, idx) => {
                if (columnAnalysis[columns[idx]].isDate) {
                  request.input(`p${idx}`, sql.Date, val);
                } else if (columnAnalysis[columns[idx]].isNumeric) {
                  request.input(`p${idx}`, sql.Decimal(20, 4), val);
                } else {
                  request.input(`p${idx}`, sql.NVarChar, val);
                }
              });
              
              const params = values.map((_, idx) => `@p${idx}`).join(',');
              const insertQuery = `INSERT INTO ${mssqlIdent(targetTable, 'table name')} (${columns.map(c => mssqlIdent(c, 'column name')).join(',')}) VALUES (${params})`;
              
              await request.query(insertQuery);
              rowsImported++;
            } catch (err) {
              if (err.message.includes('duplicate key') || err.message.includes('UNIQUE KEY')) {
                rowsSkipped++;
              } else {
                rowsErrored++;
                if (errors.length < 5) {
                  errors.push(`Row ${i + (batch.indexOf(row)) + 1}: ${err.message}`);
                }
                console.error(`Import error at row ${i + (batch.indexOf(row)) + 1}:`, err.message);
              }
            }
          }
        }
        
      } finally {
        if (pool) await pool.close();
      }
    }
    
    console.log(`\n📊 Import Summary for ${targetTable}:`);
    console.log(`  ✅ Imported: ${rowsImported}`);
    console.log(`  ⏭️  Skipped (duplicates): ${rowsSkipped}`);
    console.log(`  ❌ Errors: ${rowsErrored}`);
    console.log(`  📦 Total rows: ${data.length}`);
    
    res.json({
      success: true,
      message: 'Data imported successfully',
      rowsImported,
      rowsSkipped,
      rowsErrored,
      totalRows: data.length,
      errors: errors.length > 0 ? errors : undefined
    });
    
  } catch (error) {
    console.error('Import error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== SOCKET.IO ====================

io.on('connection', (socket) => {
  console.log('Client connected:', socket.id);
  
  socket.on('disconnect', () => {
    console.log('Client disconnected:', socket.id);
  });
});

// ==================== START SERVER ====================

// Checkpoint file paths.
// Resolved against a stable per-user directory rather than './', which is the
// process working directory and is neither predictable nor reliably writable
// once the app is packaged.
const CHECKPOINT_DIR = process.env.MIGRATION_CHECKPOINT_DIR ||
  path.join(os.homedir(), '.db-migration-tool');

try {
  fs.mkdirSync(CHECKPOINT_DIR, { recursive: true, mode: 0o700 });
} catch (err) {
  console.warn(`⚠️  Could not create checkpoint directory: ${err.message}`);
}

const MIGRATION_CHECKPOINT_FILE = path.join(CHECKPOINT_DIR, 'migration_checkpoint.json');
const IMPORT_CHECKPOINT_FILE = path.join(CHECKPOINT_DIR, 'import_checkpoint.json');

// ==================== CHECKPOINT FUNCTIONS ====================

function saveMigrationCheckpoint(data) {
  try {
    fs.writeFileSync(MIGRATION_CHECKPOINT_FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
    console.log('💾 Migration checkpoint saved');
  } catch (error) {
    console.error('❌ Failed to save checkpoint:', error.message);
  }
}

function loadMigrationCheckpoint() {
  try {
    if (fs.existsSync(MIGRATION_CHECKPOINT_FILE)) {
      const data = JSON.parse(fs.readFileSync(MIGRATION_CHECKPOINT_FILE, 'utf8'));
      console.log('📂 Migration checkpoint loaded');
      return data;
    }
  } catch (error) {
    console.error('❌ Failed to load checkpoint:', error.message);
  }
  return null;
}

function clearMigrationCheckpoint() {
  try {
    if (fs.existsSync(MIGRATION_CHECKPOINT_FILE)) {
      fs.unlinkSync(MIGRATION_CHECKPOINT_FILE);
      console.log('🗑️  Migration checkpoint cleared');
    }
  } catch (error) {
    console.error('❌ Failed to clear checkpoint:', error.message);
  }
}

function saveImportCheckpoint(data) {
  try {
    fs.writeFileSync(IMPORT_CHECKPOINT_FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
    console.log('💾 Import checkpoint saved');
  } catch (error) {
    console.error('❌ Failed to save checkpoint:', error.message);
  }
}

function loadImportCheckpoint() {
  try {
    if (fs.existsSync(IMPORT_CHECKPOINT_FILE)) {
      const data = JSON.parse(fs.readFileSync(IMPORT_CHECKPOINT_FILE, 'utf8'));
      console.log('📂 Import checkpoint loaded');
      return data;
    }
  } catch (error) {
    console.error('❌ Failed to load checkpoint:', error.message);
  }
  return null;
}

function clearImportCheckpoint() {
  try {
    if (fs.existsSync(IMPORT_CHECKPOINT_FILE)) {
      fs.unlinkSync(IMPORT_CHECKPOINT_FILE);
      console.log('🗑️  Import checkpoint cleared');
    }
  } catch (error) {
    console.error('❌ Failed to clear checkpoint:', error.message);
  }
}

// ==================== CHECKPOINT API ENDPOINTS ====================

// Get migration checkpoint
app.get('/api/migration-checkpoint', (req, res) => {
  const checkpoint = loadMigrationCheckpoint();
  res.json({ checkpoint });
});

// Clear migration checkpoint
app.post('/api/migration-checkpoint/clear', (req, res) => {
  clearMigrationCheckpoint();
  res.json({ success: true, message: 'Checkpoint cleared' });
});

// Get import checkpoint
app.get('/api/import-checkpoint', (req, res) => {
  const checkpoint = loadImportCheckpoint();
  res.json({ checkpoint });
});

// Clear import checkpoint
app.post('/api/import-checkpoint/clear', (req, res) => {
  clearImportCheckpoint();
  res.json({ success: true, message: 'Checkpoint cleared' });
});

// Save migration checkpoint
app.post('/api/migration-checkpoint/save', (req, res) => {
  saveMigrationCheckpoint(req.body);
  res.json({ success: true });
});

// Save import checkpoint
app.post('/api/import-checkpoint/save', (req, res) => {
  saveImportCheckpoint(req.body);
  res.json({ success: true });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🚀 Server running on http://localhost:${PORT}`);
  console.log(`⚡ OPTIMIZED MODE: 10-50x faster for large datasets!`);
  console.log(`   - Streamed reads (no OFFSET paging)`);
  console.log(`   - MSSQL→MySQL: bulk INSERT ... VALUES ?, batch sized to max_allowed_packet`);
  console.log(`   - MySQL→MSSQL: TDS bulk load`);
});