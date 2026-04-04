#!/bin/bash
# Fetches ttyd's default HTML and injects touch-scroll.js
# Requires ttyd to be installed. Spawns a temporary instance to grab the default page.
set -e

SCRIPT_DIR=$(cd "$(dirname "$0")/.." && pwd)
TTYD=$(which ttyd 2>/dev/null || echo /opt/homebrew/bin/ttyd)
PORT=7699

# Spawn ttyd briefly to grab its default HTML
$TTYD -p $PORT --once echo hello &
TTYD_PID=$!
sleep 1

curl -s "http://127.0.0.1:$PORT/" > "$SCRIPT_DIR/ttyd-touch.html"
kill $TTYD_PID 2>/dev/null || true
wait $TTYD_PID 2>/dev/null || true

# Inject touch-scroll.js before </body>
python3 -c "
with open('$SCRIPT_DIR/ttyd-touch.html', 'r') as f:
    html = f.read()
with open('$SCRIPT_DIR/touch-scroll.js', 'r') as f:
    js = f.read()
html = html.replace('</body>', '<script>' + js + '</script></body>')
with open('$SCRIPT_DIR/ttyd-touch.html', 'w') as f:
    f.write(html)
"

echo "Built ttyd-touch.html ($(wc -c < "$SCRIPT_DIR/ttyd-touch.html") bytes)"
