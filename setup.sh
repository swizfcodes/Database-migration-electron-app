#!/bin/bash

echo "========================================"
echo "Database Migration Tool - Electron Setup"
echo "========================================"
echo ""

# Check if Node.js is installed
if ! command -v node &> /dev/null; then
    echo "❌ ERROR: Node.js is not installed!"
    echo "Please install Node.js from https://nodejs.org/"
    exit 1
fi

echo "✓ Node.js detected: $(node --version)"
echo ""

# Install dependencies
echo "Installing Electron dependencies..."
npm install

if [ $? -ne 0 ]; then
    echo "❌ ERROR: Failed to install dependencies"
    exit 1
fi

echo ""
echo "✓ Dependencies installed"
echo ""

# Install server dependencies
echo "Installing server dependencies..."
cd server
npm install

if [ $? -ne 0 ]; then
    echo "❌ ERROR: Failed to install server dependencies"
    exit 1
fi

cd ..

echo ""
echo "✓ Server dependencies installed"
echo ""

# Check for icons
if [ ! -f "assets/icon.png" ]; then
    echo "⚠️  WARNING: icon.png not found in assets folder"
    echo "You should create app icons before building"
    echo ""
fi

echo "========================================"
echo "Setup Complete! 🎉"
echo "========================================"
echo ""
echo "Next steps:"
echo "  1. Copy your server.js to server/ folder"
echo "  2. Copy your frontend files to frontend/ folder"
echo "  3. Create icons: icon.png, icon.ico, icon.icns"
echo "  4. Run: npm start (to test)"
echo "  5. Run: npm run build (to create installer)"
echo ""
echo "For detailed instructions, see README.md"
echo ""
