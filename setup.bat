@echo off
echo ========================================
echo Database Migration Tool - Electron Setup
echo ========================================
echo.

:: Check if Node.js is installed
node --version >nul 2>&1
if %errorlevel% neq 0 (
    echo ERROR: Node.js is not installed!
    echo Please install Node.js from https://nodejs.org/
    pause
    exit /b 1
)

echo ✓ Node.js detected
echo.

:: Install dependencies
echo Installing Electron dependencies...
call npm install

if %errorlevel% neq 0 (
    echo ERROR: Failed to install dependencies
    pause
    exit /b 1
)

echo.
echo ✓ Dependencies installed
echo.

:: Install server dependencies
echo Installing server dependencies...
cd server
call npm install

if %errorlevel% neq 0 (
    echo ERROR: Failed to install server dependencies
    pause
    exit /b 1
)

cd ..

echo.
echo ✓ Server dependencies installed
echo.

:: Check for icons
if not exist "assets\icon.png" (
    echo WARNING: icon.png not found in assets folder
    echo You should create app icons before building
    echo.
)

echo ========================================
echo Setup Complete!
echo ========================================
echo.
echo Next steps:
echo   1. Copy your server.js to server\ folder
echo   2. Copy your frontend files to frontend\ folder
echo   3. Create icons: icon.png, icon.ico, icon.icns
echo   4. Run: npm start (to test)
echo   5. Run: npm run build (to create installer)
echo.
echo For detailed instructions, see README.md
echo.
pause
