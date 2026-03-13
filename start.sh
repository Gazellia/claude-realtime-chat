#!/bin/bash
# Launch OpenAI Realtime Voice + Claude Code bridge
# Usage: ./start.sh [--continue | --resume <session-id>]

export VOICE_CWD="$(pwd)"
cd "$(dirname "$0")"

# Source .env from current working directory or home
if [ -z "$OPENAI_API_KEY" ]; then
  for ENV_FILE in "$VOICE_CWD/.env" "$HOME/.env"; do
    if [ -f "$ENV_FILE" ]; then
      export $(grep '^OPENAI_API_KEY' "$ENV_FILE" | sed 's/"//g' | xargs)
      [ -n "$OPENAI_API_KEY" ] && break
    fi
  done
fi

if [ -z "$OPENAI_API_KEY" ]; then
  echo "Error: OPENAI_API_KEY not set"
  echo "Add it to .env in your project directory or export it"
  exit 1
fi

exec node bridge.mjs "$@"
