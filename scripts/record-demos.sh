#!/bin/bash
#
# Record demo videos of My Agent Learning Journey for social media.
#
# Prerequisites: asciinema, agg (installed automatically if missing)
# Output: .assets/recordings/*.cast (raw) + .assets/recordings/*.gif (shareable)
#
# Usage: ./scripts/record-demos.sh
#

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
ASSETS_DIR="$PROJECT_DIR/.assets/recordings"
DEMO_DIR="/tmp/malj-demo-$$"

mkdir -p "$ASSETS_DIR"

# --- Install dependencies if missing ---

if ! command -v asciinema &>/dev/null; then
  echo "Installing asciinema..."
  brew install asciinema
fi

if ! command -v agg &>/dev/null; then
  echo "Installing agg (asciinema gif generator)..."
  brew install agg
fi

echo ""
echo "============================================"
echo "  My Agent Learning Journey — Demo Recorder"
echo "============================================"
echo ""
echo "This script records 5 short terminal sessions."
echo "Each one captures a key moment in the app."
echo ""
echo "You perform the actions — the script records."
echo "Recordings are saved as .cast files and converted to .gif."
echo ""
echo "Output: $ASSETS_DIR/"
echo ""
echo "SETUP:"
echo "  Keep scripts/RECORDING-CHEATSHEET.md open on a second screen."
echo "  Demo directory: $DEMO_DIR"
echo "  App command:    node $PROJECT_DIR/src/cli.js"
echo ""
echo "  In each recording, run:"
echo "    cd $DEMO_DIR && node $PROJECT_DIR/src/cli.js"
echo ""

# --- Helper ---

record_scene() {
  local name="$1"
  local title="$2"
  local instructions="$3"
  local cast_file="$ASSETS_DIR/${name}.cast"
  local gif_file="$ASSETS_DIR/${name}.gif"

  echo ""
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo "  SCENE: $title"
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo ""
  echo "  What to do:"
  echo "$instructions"
  echo ""
  echo "  Tips:"
  echo "  - Move slowly and deliberately (viewers will watch at 1x)"
  echo "  - Pause 1-2 seconds on important screens"
  echo "  - Press Ctrl+D or type 'exit' when done"
  echo ""
  read -p "  Press Enter to start recording... "
  echo ""

  # Record
  asciinema rec "$cast_file" \
    --title "$title" \
    --cols 100 \
    --rows 30 \
    --idle-time-limit 3

  echo ""
  echo "  Saved: $cast_file"

  # Convert to GIF
  echo "  Converting to GIF..."
  agg "$cast_file" "$gif_file" \
    --cols 100 \
    --rows 30 \
    --speed 1 \
    --theme monokai \
    --font-size 14 2>/dev/null || {
    echo "  (GIF conversion failed — .cast file is still available)"
  }

  if [ -f "$gif_file" ]; then
    local size=$(du -h "$gif_file" | cut -f1)
    echo "  GIF: $gif_file ($size)"
  fi
  echo ""
}

# --- Set up a clean demo directory ---

echo "Setting up clean demo directory at $DEMO_DIR..."
mkdir -p "$DEMO_DIR"

# --- Scene 1: Landing Page ---

record_scene "01-landing-page" \
  "Landing Page & Course Library" \
  "  1. cd $DEMO_DIR
  2. Run: node $PROJECT_DIR/src/cli.js
  3. Wait for the MY AGENT logo to animate in
  4. Pause 2-3 seconds on the landing page
  5. Press Ctrl+D to end"

# --- Scene 2: Onboarding Flow ---

record_scene "02-onboarding" \
  "New User Onboarding" \
  "  1. cd $DEMO_DIR
  2. Run: node $PROJECT_DIR/src/cli.js
  3. Press Enter on the landing page
  4. Type a name, press Enter
  5. Type an email, press Enter
  6. Answer the 3 survey questions (press 1, 2, or 3 for each)
  7. You'll land on the course map — pause 2 seconds
  8. Press Ctrl+D to end"

# --- Scene 3: Lesson with Claude Tailoring ---

record_scene "03-adaptive-lesson" \
  "Adaptive Lesson (Claude Tailoring)" \
  "  1. cd $DEMO_DIR
  2. Run: node $PROJECT_DIR/src/cli.js
  3. Press Enter to resume
  4. Press 1 to continue to a lesson
  5. Press Enter to enter the lesson
  6. Watch Claude tailor the section (spinner then content appears)
  7. Pause 3-4 seconds on the tailored content
  8. Press 1 to advance to next section
  9. Press Ctrl+D to end"

# --- Scene 4: Guide Q&A ---

record_scene "04-guide-qa" \
  "Ask Your Guide (Context-Aware Q&A)" \
  "  1. cd $DEMO_DIR
  2. Run: node $PROJECT_DIR/src/cli.js
  3. Resume and enter a lesson
  4. Press 'a' to ask your guide
  5. Type a question about what you're reading
  6. Press Enter — watch the response load
  7. Pause 3-4 seconds on the response
  8. Press Esc to return to the lesson
  9. Press Ctrl+D to end"

# --- Scene 5: Sidequest ---

record_scene "05-sidequest" \
  "Sidequest Mode (Free Exploration)" \
  "  1. cd $DEMO_DIR
  2. Run: node $PROJECT_DIR/src/cli.js
  3. Resume and enter a lesson
  4. Press 's' to start a sidequest
  5. Type a curious question — something tangential
  6. Press Enter — watch the response
  7. Pause 2-3 seconds
  8. Press Esc to exit the sidequest
  9. Watch the takeaway generate
  10. Press any key to return
  11. Press Ctrl+D to end"

# --- Summary ---

echo ""
echo "============================================"
echo "  All recordings complete!"
echo "============================================"
echo ""
echo "Files saved to: $ASSETS_DIR/"
echo ""
ls -lh "$ASSETS_DIR/" 2>/dev/null
echo ""
echo "Cast files (.cast) can be shared on asciinema.org"
echo "GIF files (.gif) can be posted on Twitter, GitHub, etc."
echo ""
echo "To replay a recording: asciinema play $ASSETS_DIR/01-landing-page.cast"
echo ""

# Cleanup demo dir
echo "Clean up demo directory? (y/n)"
read -p "> " cleanup
if [ "$cleanup" = "y" ]; then
  rm -rf "$DEMO_DIR"
  echo "Cleaned up $DEMO_DIR"
fi
