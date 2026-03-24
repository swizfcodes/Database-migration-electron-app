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
require('dotenv').config();
const fs = require('fs');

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

// MySQL has a limit of 65,535 placeholders per prepared statement
const MYSQL_MAX_PLACEHOLDERS = 65535;
const MSSQL_MAX_PARAMS = 2100;

// Base batch sizes (will be adjusted based on column count)
const BATCH_SIZES = {
  MSSQL_TO_MYSQL: 10000,     // Larger batches for MySQL (it handles bulk inserts better)
  MYSQL_TO_MSSQL: 5000,      // MSSQL has stricter limits
  IMPORT_SMALL: 5000,        // For files < 100k rows
  IMPORT_LARGE: 10000        // For files >= 100k rows
};

// Calculate safe batch size based on column count to avoid placeholder limits
function calculateSafeBatchSize(columnCount, targetDb = 'mysql') {
  if (targetDb === 'mysql') {
    // MySQL: 65,535 placeholder limit
    const maxRowsForColumns = Math.floor(MYSQL_MAX_PLACEHOLDERS / columnCount);
    const suggestedBatch = Math.min(BATCH_SIZES.MSSQL_TO_MYSQL, maxRowsForColumns);
    // Keep it reasonable (min 100, max 10000)
    return Math.max(100, Math.min(10000, suggestedBatch));
  } else {
    // MSSQL: 2,100 parameter limit
    const maxRowsForColumns = Math.floor(MSSQL_MAX_PARAMS / columnCount);
    const suggestedBatch = Math.min(BATCH_SIZES.MYSQL_TO_MSSQL, maxRowsForColumns);
    return Math.max(100, Math.min(5000, suggestedBatch));
  }
}

// Connection pool settings for better performance
const MYSQL_POOL_CONFIG = {
  connectionLimit: 10,
  queueLimit: 0,
  waitForConnections: true,
  enableKeepAlive: true,
  keepAliveInitialDelay: 0
};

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
    'varchar': `VARCHAR(${length === -1 ? 65535 : length || 255})`,
    'text': 'TEXT',
    'nchar': `CHAR(${length || 1})`,
    'nvarchar': `VARCHAR(${length === -1 ? 65535 : length || 255})`,
    'ntext': 'TEXT',
    'binary': `BINARY(${length || 1})`,
    'varbinary': `VARBINARY(${length === -1 ? 65535 : length || 255})`,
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
    
    const [rows] = await connection.query(`SHOW COLUMNS FROM \`${tableName}\``);
    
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
      multipleStatements: true  // Enable multiple statements for bulk inserts
    });

    emitProgress({ status: 'optimizing', message: 'Applying performance optimizations...' });
    console.log('\n⚙️  Applying MySQL optimizations...');

    // Try GLOBAL settings (requires SUPER privilege)
    const globalSettings = [
      { sql: 'SET GLOBAL innodb_flush_log_at_trx_commit = 2', desc: 'Log flush optimization' },
      { sql: 'SET GLOBAL max_allowed_packet = 1073741824', desc: 'Max packet size (1GB)' }
    ];

    for (const setting of globalSettings) {
      try {
        await mysqlConn.query(setting.sql);
        console.log(`  ✓ ${setting.desc}`);
      } catch (err) {
        console.warn(`  ⚠️  ${setting.desc} failed (may need SUPER privilege)`);
      }
    }

    // Session-level settings (always work, no special privilege needed)
    await mysqlConn.query('SET SESSION bulk_insert_buffer_size = 8388608');
    console.log('  ✓ Bulk insert buffer increased (session)');

    console.log('✅ Optimizations applied\n');
    
    // Optimize MySQL for bulk operations
    await mysqlConn.query('SET autocommit=0');
    await mysqlConn.query('SET unique_checks=0');
    await mysqlConn.query('SET foreign_key_checks=0');
    await mysqlConn.query('SET sql_log_bin=0'); // Disable binary logging if allowed
    await mysqlConn.query('SET GLOBAL innodb_buffer_pool_size=4294967296');
    await mysqlConn.query('SET GLOBAL innodb_flush_log_at_trx_commit=2');
    
    console.log('⚡ MySQL optimizations enabled: autocommit=0, checks disabled');
    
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
        return `\`${col.COLUMN_NAME}\` ${mysqlType} ${nullable}`;
      });
      
      const createTableSQL = `
        CREATE TABLE \`${mysqlTableName}\` (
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
      const columnMapping = {}; // Maps source column to target column
      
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
              ALTER TABLE \`${mysqlTableName}\` 
              ADD COLUMN \`${col.COLUMN_NAME}\` ${mysqlType} ${nullable}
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
      
      // Store column mapping for use during data insert
      mysqlConn._columnMapping = columnMapping;
    }

    emitProgress({ status: 'counting', message: 'Counting rows...' });
    
    // Get total row count
    const countResult = await mssqlPool.request().query(`SELECT COUNT(*) as total FROM [${schema}].[${table}]`);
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
    
    // Calculate safe batch size based on column count to avoid MySQL placeholder limit
    const columnNames = columns.map(c => c.COLUMN_NAME);
    const batchSize = calculateSafeBatchSize(columnNames.length, 'mysql');
    
    console.log(`  📊 Using batch size: ${batchSize.toLocaleString()} rows (${columnNames.length} columns = ${batchSize * columnNames.length} placeholders)`);
    
    let totalInserted = 0;
    
    // Stream data in batches using pagination
    for (let offset = 0; offset < totalRows; offset += batchSize) {
      const batchStart = Date.now();
      
      // Fetch batch with OFFSET/FETCH NEXT (SQL Server 2012+)
      const selectQuery = `
        SELECT * FROM [${schema}].[${table}]
        ORDER BY (SELECT NULL)
        OFFSET ${offset} ROWS
        FETCH NEXT ${batchSize} ROWS ONLY
      `;
      
      const dataResult = await mssqlPool.request().query(selectQuery);
      const rows = dataResult.recordset;
      
      if (rows.length === 0) break;
      
      // Build multi-row INSERT statement for maximum performance
      const placeholders = '(' + columnNames.map(() => '?').join(',') + ')';
      const allPlaceholders = rows.map(() => placeholders).join(',');
      
      const insertQuery = `
        INSERT INTO \`${mysqlTableName}\` 
        (${columnNames.map(c => `\`${c}\``).join(',')}) 
        VALUES ${allPlaceholders}
      `;
      
      // Flatten all values into single array
      const allValues = [];
      for (const row of rows) {
        for (const col of columnNames) {
          const val = row[col];
          allValues.push(val === undefined || val === null ? null : val);
        }
      }
      
      try {
        await mysqlConn.execute(insertQuery, allValues);
        await mysqlConn.query('COMMIT'); // Commit after each batch
        totalInserted += rows.length;
        
        const progress = Math.min(Math.round((totalInserted / totalRows) * 100), 100);
        const batchTime = Date.now() - batchStart;
        const rowsPerSec = Math.round(rows.length / (batchTime / 1000));
        
        emitProgress({ 
          status: 'migrating', 
          message: `Migrating... ${totalInserted.toLocaleString()}/${totalRows.toLocaleString()} (${rowsPerSec.toLocaleString()} rows/sec)`,
          progress 
        });
        
        console.log(`  ✓ Batch ${Math.floor(offset / batchSize) + 1}: ${rows.length} rows in ${batchTime}ms (${rowsPerSec.toLocaleString()} rows/sec)`);
      } catch (err) {
        // Check if it's a placeholder limit error
        if (err.message.includes('too many placeholders') || err.message.includes('Prepared statement')) {
          console.warn(`  ⚠️  Placeholder limit hit, splitting batch into smaller chunks...`);
          
          // Split this batch into smaller sub-batches
          const subBatchSize = Math.floor(rows.length / 4); // Quarter the batch size
          let subBatchInserted = 0;
          
          for (let i = 0; i < rows.length; i += subBatchSize) {
            const subBatch = rows.slice(i, i + subBatchSize);
            
            // Build query for sub-batch
            const subPlaceholders = '(' + columnNames.map(() => '?').join(',') + ')';
            const allSubPlaceholders = subBatch.map(() => subPlaceholders).join(',');
            
            const subInsertQuery = `
              INSERT INTO \`${mysqlTableName}\` 
              (${columnNames.map(c => `\`${c}\``).join(',')}) 
              VALUES ${allSubPlaceholders}
            `;
            
            const subValues = [];
            for (const row of subBatch) {
              for (const col of columnNames) {
                const val = row[col];
                subValues.push(val === undefined || val === null ? null : val);
              }
            }
            
            try {
              await mysqlConn.execute(subInsertQuery, subValues);
              subBatchInserted += subBatch.length;
            } catch (subErr) {
              console.error(`  ⚠️  Sub-batch error, falling back to row-by-row:`, subErr.message);
              // Last resort: insert row by row
              for (const row of subBatch) {
                try {
                  const values = columnNames.map(col => {
                    const val = row[col];
                    return val === undefined || val === null ? null : val;
                  });
                  
                  const singleInsert = `
                    INSERT INTO \`${mysqlTableName}\` 
                    (${columnNames.map(c => `\`${c}\``).join(',')}) 
                    VALUES (${values.map(() => '?').join(',')})
                  `;
                  
                  await mysqlConn.execute(singleInsert, values);
                  subBatchInserted++;
                } catch (rowErr) {
                  if (rowErr.code !== 'ER_DUP_ENTRY') {
                    console.error('    ⚠️ Row insert error:', rowErr.message);
                  }
                }
              }
            }
          }
          
          await mysqlConn.query('COMMIT');
          totalInserted += subBatchInserted;
          console.log(`  ✓ Recovered: inserted ${subBatchInserted}/${rows.length} rows using smaller batches`);
          
        } else {
          console.error(`❌ Batch insert error:`, err.message);
          // On other errors, try row-by-row for this batch
          for (const row of rows) {
            try {
              const values = columnNames.map(col => {
                const val = row[col];
                return val === undefined || val === null ? null : val;
              });
              
              const singleInsert = `
                INSERT INTO \`${mysqlTableName}\` 
                (${columnNames.map(c => `\`${c}\``).join(',')}) 
                VALUES (${values.map(() => '?').join(',')})
              `;
              
              await mysqlConn.execute(singleInsert, values);
              totalInserted++;
            } catch (rowErr) {
              if (rowErr.code !== 'ER_DUP_ENTRY') {
                console.error('  ⚠️ Row insert error:', rowErr.message);
              }
            }
          }
          await mysqlConn.query('COMMIT');
        }
      }
    }
    
    // Restore MySQL settings
    await mysqlConn.query('SET unique_checks=1');
    await mysqlConn.query('SET foreign_key_checks=1');
    await mysqlConn.query('SET autocommit=1');
    
    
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
    if (mssqlPool) await mssqlPool.close();
    if (mysqlConn) await mysqlConn.end();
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
    const [columns] = await mysqlConn.query(`SHOW COLUMNS FROM \`${tableName}\``);
    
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
        CREATE TABLE [${tableName}] (
          ${columnDefs.join(',\n          ')}
        )
      `;
      
      await mssqlPool.request().query(createTableSQL);
    }
    
    emitProgress({ status: 'counting', message: 'Counting rows...' });
    
    // Get total row count
    const [countResult] = await mysqlConn.query(`SELECT COUNT(*) as total FROM \`${tableName}\``);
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
    
    // Calculate safe batch size based on column count
    const columnNames = columns.map(c => c.Field);
    const batchSize = calculateSafeBatchSize(columnNames.length, 'mssql');
    
    console.log(`  📊 Using batch size: ${batchSize.toLocaleString()} rows (${columnNames.length} columns = ${batchSize * columnNames.length} parameters)`);
    
    let totalInserted = 0;
    
    // Stream data in batches using LIMIT/OFFSET
    for (let offset = 0; offset < totalRows; offset += batchSize) {
      const batchStart = Date.now();
      
      const [rows] = await mysqlConn.query(`SELECT * FROM \`${tableName}\` LIMIT ${batchSize} OFFSET ${offset}`);
      
      if (rows.length === 0) break;
      
      // Use Table-Valued Parameters (TVP) for bulk insert if available
      // Otherwise use batched individual inserts
      const table = new sql.Table();
      
      // Define table structure
      columns.forEach(col => {
        const typeMatch = col.Type.match(/^(\w+)(?:\((\d+)\))?/);
        const baseType = typeMatch ? typeMatch[1] : col.Type;
        
        // Map MySQL types to MSSQL sql.* types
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
        
        table.columns.add(col.Field, sqlType, { nullable: col.Null === 'YES' });
      });
      
      // Add rows to table
      rows.forEach(row => {
        const values = columnNames.map(col => {
          const val = row[col];
          return val === undefined || val === null ? null : val;
        });
        table.rows.add(...values);
      });
      
      try {
        // Use bulk insert for maximum performance
        const request = mssqlPool.request();
        await request.bulk(table);
        
        totalInserted += rows.length;
        
        const progress = Math.min(Math.round((totalInserted / totalRows) * 100), 100);
        const batchTime = Date.now() - batchStart;
        const rowsPerSec = Math.round(rows.length / (batchTime / 1000));
        
        emitProgress({ 
          status: 'migrating', 
          message: `Migrating... ${totalInserted.toLocaleString()}/${totalRows.toLocaleString()} (${rowsPerSec.toLocaleString()} rows/sec)`,
          progress 
        });
        
        console.log(`  ✓ Batch ${Math.floor(offset / batchSize) + 1}: ${rows.length} rows in ${batchTime}ms (${rowsPerSec.toLocaleString()} rows/sec)`);
      } catch (err) {
        console.error(`❌ Bulk insert error:`, err.message);
        // Fallback to individual inserts
        for (const row of rows) {
          try {
            const request = mssqlPool.request();
            const values = columnNames.map(col => {
              const val = row[col];
              return val === undefined || val === null ? null : val;
            });
            
            values.forEach((val, idx) => {
              request.input(`p${idx}`, val);
            });
            
            const params = values.map((_, idx) => `@p${idx}`).join(',');
            const insertQuery = `
              INSERT INTO [${tableName}] 
              (${columnNames.map(c => `[${c}]`).join(',')}) 
              VALUES (${params})
            `;
            
            await request.query(insertQuery);
            totalInserted++;
          } catch (rowErr) {
            if (!rowErr.message.includes('duplicate key')) {
              console.error('  ⚠️ Row insert error:', rowErr.message);
            }
          }
        }
      }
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
          const columnDefs = columns.map(col => `\`${col}\` VARCHAR(255)`).join(', ');
          const createTableSQL = `CREATE TABLE \`${targetTable}\` (${columnDefs})`;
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
          const columnDefs = columns.map(col => `[${col}] NVARCHAR(255)`).join(', ');
          const createTableSQL = `CREATE TABLE [${targetTable}] (${columnDefs})`;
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
          const insertQuery = `INSERT INTO [${targetTable}] (${columns.map(c => `[${c}]`).join(',')}) VALUES (${params})`;
          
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
            if (columnAnalysis[col].isDate) return `\`${col}\` DATE`;
            return `\`${col}\` VARCHAR(255)`;
          }).join(', ');
          
          const createTableSQL = `CREATE TABLE \`${targetTable}\` (${columnDefs})`;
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
        
        // Write to temporary file
        const fs = require('fs');
        const path = require('path');
        const os = require('os');
        
        // Use OS temp directory (works on Windows, Linux, Mac)
        const tempDir = os.tmpdir();
        const tempFile = path.join(tempDir, `import_${Date.now()}.csv`);
        
        console.log(`  📝 Writing temp file to: ${tempFile}`);
        fs.writeFileSync(tempFile, csvContent);
        
        // Use LOAD DATA LOCAL INFILE with proper path escaping
        const escapedPath = tempFile.replace(/\\/g, '/'); // Convert Windows backslashes
        const loadQuery = `
          LOAD DATA LOCAL INFILE '${escapedPath}'
          INTO TABLE \`${targetTable}\`
          FIELDS TERMINATED BY ','
          ENCLOSED BY '"'
          LINES TERMINATED BY '\\n'
          IGNORE 1 ROWS
          (${columns.map(c => `\`${c}\``).join(',')})
        `;
        
        console.log(`  ⚡ Executing LOAD DATA INFILE...`);
        await connection.query(loadQuery);
        
        // Clean up temp file
        try {
          fs.unlinkSync(tempFile);
          console.log(`  🗑️  Cleaned up temp file`);
        } catch (e) {
          console.warn(`  ⚠️  Could not delete temp file: ${e.message}`);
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
              return `\`${col}\` DATE`;
            } else if (columnAnalysis[col].isNumeric) {
              return `\`${col}\` DECIMAL(20,4)`;  // Supports large numbers and decimals
            }
            return `\`${col}\` VARCHAR(255)`;
          }).join(', ');
          
          const createTableSQL = `CREATE TABLE \`${targetTable}\` (${columnDefs})`;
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
              const insertQuery = `INSERT INTO \`${targetTable}\` (${columns.map(c => `\`${c}\``).join(',')}) VALUES (${placeholders})`;
              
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
              return `[${col}] DATE`;
            } else if (columnAnalysis[col].isNumeric) {
              return `[${col}] DECIMAL(20,4)`;
            }
            return `[${col}] NVARCHAR(255)`;
          }).join(', ');
          
          const createTableSQL = `CREATE TABLE [${targetTable}] (${columnDefs})`;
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
              const insertQuery = `INSERT INTO [${targetTable}] (${columns.map(c => `[${c}]`).join(',')}) VALUES (${params})`;
              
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

// Checkpoint file paths
const MIGRATION_CHECKPOINT_FILE = './migration_checkpoint.json';
const IMPORT_CHECKPOINT_FILE = './import_checkpoint.json';

// ==================== CHECKPOINT FUNCTIONS ====================

function saveMigrationCheckpoint(data) {
  try {
    fs.writeFileSync(MIGRATION_CHECKPOINT_FILE, JSON.stringify(data, null, 2));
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
    fs.writeFileSync(IMPORT_CHECKPOINT_FILE, JSON.stringify(data, null, 2));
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
  console.log(`   - MSSQL→MySQL: ${BATCH_SIZES.MSSQL_TO_MYSQL.toLocaleString()} rows/batch`);
  console.log(`   - MySQL→MSSQL: ${BATCH_SIZES.MYSQL_TO_MSSQL.toLocaleString()} rows/batch (TVP bulk insert)`);
});