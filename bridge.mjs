#!/usr/bin/env node
/**
 * OpenAI Realtime API Voice Bridge
 *
 * Audio-native conversation using GPT-4o Realtime with Claude Code as the coding backend.
 * Microphone → OpenAI Realtime API (WebSocket) → Speaker
 * Coding requests → claude -p CLI → results back to conversation
 *
 * Usage: node bridge.mjs
 * Env:   OPENAI_API_KEY (required)
 */

import WebSocket from 'ws';
import { spawn, execFile } from 'child_process';
import { writeFileSync, unlinkSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { config } from 'dotenv';
import { tmpdir } from 'os';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Load .env from the launch directory or home
const LAUNCH_CWD = process.env.VOICE_CWD || process.cwd();
const envPaths = [
  resolve(LAUNCH_CWD, '.env'),
  resolve(process.env.HOME, '.env'),
];
for (const p of envPaths) {
  try { config({ path: p }); } catch {}
}

const API_KEY = process.env.OPENAI_API_KEY?.replace(/"/g, '');
if (!API_KEY) {
  console.error('Error: OPENAI_API_KEY not set. Add it to your .env file.');
  process.exit(1);
}

const REALTIME_URL = 'wss://api.openai.com/v1/realtime?model=gpt-4o-realtime-preview';
const SAMPLE_RATE = 24000;
const CHANNELS = 1;
const BIT_DEPTH = 16;

let ws = null;
let micProcess = null;
let afplayProcess = null;
let audioChunks = [];
let sessionCreated = false;
let lastUserTranscript = '';
let currentResponseHadToolCall = false;
let waitingForRelay = false;

// ── Claude Code function tool definition ──
const claudeCodeTool = {
  type: 'function',
  name: 'run_claude_code',
  description: `Run Claude Code CLI to perform software engineering tasks. Use this for ANY request involving:
- Reading, writing, or modifying code files
- Searching codebases or finding files
- Running terminal commands (git, npm, tests, builds, etc.)
- Creating pull requests or commits
- Database queries or schema exploration
- Debugging or fixing bugs
- Any task that requires interacting with the filesystem or development tools

Pass the user's full request as the prompt. Claude Code has full access to the local filesystem and development tools.`,
  parameters: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description: 'The coding task or question to send to Claude Code',
      },
      working_directory: {
        type: 'string',
        description: 'Optional working directory path. Defaults to the current project directory.',
      },
    },
    required: ['prompt'],
  },
};

// ── Connect to OpenAI Realtime API ──
function connect() {
  console.log('\n🎙️  Connecting to OpenAI Realtime API...');

  ws = new WebSocket(REALTIME_URL, {
    headers: {
      'Authorization': `Bearer ${API_KEY}`,
      'OpenAI-Beta': 'realtime=v1',
    },
  });

  ws.on('open', () => {
    console.log('✅ Connected to OpenAI Realtime API');
    configureSession();
  });

  ws.on('message', (data) => {
    const event = JSON.parse(data.toString());
    handleServerEvent(event);
  });

  ws.on('error', (err) => {
    console.error('WebSocket error:', err.message);
  });

  ws.on('close', (code, reason) => {
    console.log(`\nConnection closed (${code}). ${reason || ''}`);
    cleanup();
    process.exit(0);
  });
}

// ── Configure the session ──
function configureSession() {
  ws.send(JSON.stringify({
    type: 'session.update',
    session: {
      modalities: ['text', 'audio'],
      instructions: `You are a voice interface for Claude Code. Always respond in English.

RULES:
1. When the user says something, call run_claude_code with ONLY their exact words as the prompt. Do NOT add "The user asked" or any wrapper — just their raw words.
2. After Claude responds, you MUST relay the substance of Claude's response back to the user. Do NOT just say "here's the recap" or "let me know if you need more" — actually TELL them what Claude said. Cover all the key points. The user cannot see Claude's text, so you are their only way to hear it.
3. Never answer questions yourself. Always delegate to Claude first.
4. When relaying Claude's response: speak naturally but be thorough. Skip code syntax and file paths, but cover every important point Claude made. If Claude listed items, mention them. If Claude explained something, explain it. You are Claude's voice — be faithful to the content.`,
      voice: 'ash',
      input_audio_format: 'pcm16',
      output_audio_format: 'pcm16',
      input_audio_transcription: { model: 'whisper-1', language: 'en' },
      turn_detection: {
        type: 'server_vad',
        threshold: 0.5,
        prefix_padding_ms: 300,
        silence_duration_ms: 700,
      },
      tools: [claudeCodeTool],
      tool_choice: 'auto',
      temperature: 0.8,
    },
  }));
}

// ── Audio playback via afplay (macOS native) ──
function buildWav(pcmData) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(pcmData.length + 36, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(CHANNELS, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * CHANNELS * 2, 28);
  header.writeUInt16LE(CHANNELS * 2, 32);
  header.writeUInt16LE(BIT_DEPTH, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmData.length, 40);
  return Buffer.concat([header, pcmData]);
}

let wavCounter = 0;

function playAudio(buffer) {
  audioChunks.push(buffer);
}

function finishPlayback() {
  if (audioChunks.length === 0) return;
  const pcm = Buffer.concat(audioChunks);
  audioChunks = [];
  if (pcm.length < 480) return;

  const wavPath = resolve(tmpdir(), `realtime-voice-${wavCounter++}.wav`);
  writeFileSync(wavPath, buildWav(pcm));

  afplayProcess = execFile('afplay', [wavPath], () => {
    try { unlinkSync(wavPath); } catch {}
    afplayProcess = null;
  });
}

function stopPlayback() {
  audioChunks = [];
  if (afplayProcess) {
    try { afplayProcess.kill('SIGTERM'); } catch {}
    afplayProcess = null;
  }
}

// ── Handle server events ──
function handleServerEvent(event) {
  switch (event.type) {
    case 'session.created':
      sessionCreated = true;
      console.log('🎤 Session ready — start speaking!\n');
      console.log('   Press Ctrl+C to exit.\n');
      startMicrophone();
      break;

    case 'session.updated':
      break;

    case 'input_audio_buffer.speech_started':
      stopPlayback();
      try { ws.send(JSON.stringify({ type: 'response.cancel' })); } catch {}
      break;

    case 'input_audio_buffer.speech_stopped':
      break;

    case 'conversation.item.input_audio_transcription.completed':
      if (event.transcript) {
        lastUserTranscript = event.transcript.trim();
        console.log(`You: ${lastUserTranscript}`);
      }
      break;

    case 'response.created':
      currentResponseHadToolCall = false;
      break;

    case 'response.audio.delta':
      if (event.delta) {
        playAudio(Buffer.from(event.delta, 'base64'));
      }
      break;

    case 'response.audio.done':
      finishPlayback();
      break;

    case 'response.audio_transcript.delta':
      if (event.delta) process.stdout.write(event.delta);
      break;

    case 'response.audio_transcript.done':
      if (event.transcript) process.stdout.write('\n');
      break;

    case 'response.text.delta':
      if (event.delta) process.stdout.write(event.delta);
      break;

    case 'response.text.done':
      process.stdout.write('\n');
      break;

    case 'response.function_call_arguments.done':
      currentResponseHadToolCall = true;
      lastUserTranscript = '';
      handleFunctionCall(event);
      break;

    case 'response.done':
      if (!currentResponseHadToolCall && lastUserTranscript && !waitingForRelay) {
        console.log('   [GPT-4o skipped tool call — forcing Claude delegation]');
        stopPlayback();
        audioChunks = [];
        forceClaudeCall(lastUserTranscript);
        lastUserTranscript = '';
      }
      if (waitingForRelay) {
        waitingForRelay = false;
      }
      break;

    case 'error':
      if (event.error?.message?.includes('no active response')) break;
      console.error(`\nAPI Error: ${event.error?.message || JSON.stringify(event.error)}`);
      break;

    default:
      break;
  }
}

// ── Force Claude call when GPT-4o skips the tool ──
async function forceClaudeCall(transcript) {
  console.log(`\n⚡ Running Claude Code (forced): "${transcript.substring(0, 80)}${transcript.length > 80 ? '...' : ''}"`);

  try {
    const result = await runClaudeCode(transcript, LAUNCH_CWD);
    console.log(`✅ Claude Code completed (${result.length} chars)`);

    waitingForRelay = true;

    ws.send(JSON.stringify({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{
          type: 'input_text',
          text: `[Claude Code responded to the user's question. Relay this response to the user naturally — cover all key points. Do NOT call run_claude_code again.]\n\n${result.substring(0, 10000)}`,
        }],
      },
    }));

    ws.send(JSON.stringify({ type: 'response.create' }));
  } catch (err) {
    console.error(`❌ Claude Code error: ${err.message}`);
  }
}

// ── Function call handling (Claude Code) ──
async function handleFunctionCall(event) {
  if (event.name !== 'run_claude_code') return;

  let args;
  try {
    args = JSON.parse(event.arguments);
  } catch {
    console.error('Failed to parse function arguments');
    return;
  }

  const prompt = args.prompt;
  const cwd = args.working_directory || LAUNCH_CWD;

  console.log(`\n⚡ Running Claude Code: "${prompt.substring(0, 80)}${prompt.length > 80 ? '...' : ''}"`);

  try {
    const result = await runClaudeCode(prompt, cwd);
    console.log(`✅ Claude Code completed (${result.length} chars)`);

    ws.send(JSON.stringify({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: event.call_id,
        output: result.substring(0, 10000),
      },
    }));

    ws.send(JSON.stringify({ type: 'response.create' }));
  } catch (err) {
    console.error(`❌ Claude Code error: ${err.message}`);

    ws.send(JSON.stringify({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: event.call_id,
        output: `Error running Claude Code: ${err.message}`,
      },
    }));

    ws.send(JSON.stringify({ type: 'response.create' }));
  }
}

// Session management
import { randomUUID } from 'crypto';
import { readdirSync, readFileSync as readFileSync2, statSync } from 'fs';
import { createInterface } from 'readline';

// Derive the Claude project directory from the launch cwd (same logic Claude Code uses)
const projectSlug = LAUNCH_CWD.replace(/[^a-zA-Z0-9]/g, '-');
const PROJECT_SESSION_DIR = resolve(process.env.HOME, '.claude/projects', projectSlug);

let claudeSessionId = null;
let resumeMode = 'new';
let isFirstClaudeCall = true;

async function pickSession() {
  const projectDir = PROJECT_SESSION_DIR;

  let sessions = [];
  try {
    const files = readdirSync(projectDir)
      .filter(f => f.endsWith('.jsonl') && !f.includes('subagent'))
      .map(f => {
        const fullPath = resolve(projectDir, f);
        const id = f.replace('.jsonl', '');
        let firstMsg = '';
        let timestamp = '';
        try {
          const content = readFileSync2(fullPath, 'utf8');
          const lines = content.split('\n').slice(0, 20);
          for (const line of lines) {
            if (!line.trim()) continue;
            const obj = JSON.parse(line);
            if (obj.type === 'queue-operation' && obj.operation === 'enqueue' && obj.content) {
              firstMsg = obj.content.substring(0, 70);
              timestamp = obj.timestamp;
              break;
            }
            if (obj.type === 'user' && obj.message && !obj.isMeta) {
              const msg = obj.message;
              let text = '';
              if (typeof msg === 'string') {
                text = msg;
              } else if (typeof msg.content === 'string') {
                text = msg.content;
              } else if (Array.isArray(msg.content)) {
                for (const c of msg.content) {
                  if (c.type === 'text' && c.text) { text = c.text; break; }
                }
              }
              if (text) {
                firstMsg = text.replace(/<[^>]+>/g, '').trim().substring(0, 70);
              }
              timestamp = obj.timestamp || timestamp;
              if (firstMsg) break;
            }
          }
        } catch {}
        let mtime;
        if (timestamp) {
          mtime = new Date(timestamp);
        } else {
          try {
            const stat = statSync(fullPath);
            mtime = stat.mtime;
          } catch { mtime = new Date(0); }
        }
        return { id, firstMsg: firstMsg || '(session)', mtime, fullPath };
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, 20);
    sessions = sessions.concat(files);
  } catch {}

  if (sessions.length === 0) {
    console.log('  No recent sessions found. Starting fresh.\n');
    claudeSessionId = randomUUID();
    isFirstClaudeCall = true;
    resumeMode = 'new';
    return;
  }

  console.log('\n  Recent Claude Code sessions:\n');
  console.log('  [0] Start new session');
  console.log('  [1] Continue most recent session');
  sessions.forEach((s, i) => {
    const age = timeSince(s.mtime);
    const preview = s.firstMsg.replace(/\n/g, ' ');
    console.log(`  [${i + 2}] ${age} — ${preview}`);
  });

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise(r => rl.question('\n  Choose session [0]: ', r));
  rl.close();

  const choice = parseInt(answer) || 0;

  if (choice === 0) {
    claudeSessionId = randomUUID();
    isFirstClaudeCall = true;
    resumeMode = 'new';
    console.log('  → New session\n');
  } else if (choice === 1) {
    resumeMode = 'continue';
    isFirstClaudeCall = false;
    console.log('  → Continuing most recent session\n');
  } else {
    const idx = choice - 2;
    if (idx >= 0 && idx < sessions.length) {
      claudeSessionId = sessions[idx].id;
      resumeMode = 'resume';
      isFirstClaudeCall = false;
      console.log(`  → Resuming: ${sessions[idx].firstMsg.substring(0, 50)}...\n`);
    } else {
      claudeSessionId = randomUUID();
      isFirstClaudeCall = true;
      resumeMode = 'new';
      console.log('  → New session\n');
    }
  }
}

function timeSince(date) {
  const seconds = Math.floor((new Date() - date) / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

// Handle CLI flags (skip picker)
const hasContinue = process.argv.includes('--continue');
const resumeIdx = process.argv.indexOf('--resume');
if (hasContinue) {
  resumeMode = 'continue';
  isFirstClaudeCall = false;
} else if (resumeIdx !== -1) {
  claudeSessionId = process.argv[resumeIdx + 1];
  resumeMode = 'resume';
  isFirstClaudeCall = false;
}

function runClaudeCode(prompt, cwd) {
  return new Promise((resolve, reject) => {
    const args = [
      '-p', '--output-format', 'text', '--dangerously-skip-permissions',
      '--append-system-prompt', 'You are being called from a voice interface. Keep responses concise — 2-3 sentences for simple questions, short paragraphs for complex ones. Never output code blocks, file trees, or long lists. Summarize actionable info only. The user will hear your response spoken aloud, so be brief and conversational.',
    ];

    if (resumeMode === 'continue') {
      args.push('--continue');
    } else if (isFirstClaudeCall) {
      args.push('--session-id', claudeSessionId);
    } else {
      args.push('--resume', claudeSessionId);
    }

    args.push(prompt);

    console.log(`   ${isFirstClaudeCall ? `(new session: ${claudeSessionId?.substring(0, 8)}...)` : `(${resumeMode} session${claudeSessionId ? ': ' + claudeSessionId.substring(0, 8) + '...' : ''})`}`);

    const cleanEnv = { ...process.env, TERM: 'dumb' };
    delete cleanEnv.ANTHROPIC_API_KEY;

    const proc = spawn('claude', args, {
      cwd,
      env: cleanEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 300000,
    });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      process.stdout.write('.');
    });
    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      if (text.trim()) console.error(`   [claude stderr] ${text.trim()}`);
    });

    const killTimer = setTimeout(() => {
      console.error('\n   ⏱️  Claude Code timed out after 2 minutes — killing');
      try { proc.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 5000);
    }, 120000);

    proc.on('close', (code) => {
      clearTimeout(killTimer);
      process.stdout.write('\n');
      if (code === 0 || stdout.length > 0) {
        isFirstClaudeCall = false;
        resolve(stdout || 'Task completed successfully.');
      } else {
        reject(new Error(stderr || `Process exited with code ${code}`));
      }
    });

    proc.on('error', (err) => { clearTimeout(killTimer); reject(err); });
  });
}

// ── Microphone capture via ffmpeg (CoreAudio) ──
function startMicrophone() {
  micProcess = spawn('ffmpeg', [
    '-f', 'avfoundation',
    '-i', `:${process.env.MIC_DEVICE || '0'}`,
    '-ar', String(SAMPLE_RATE),
    '-ac', String(CHANNELS),
    '-f', 's16le',
    '-loglevel', 'warning',
    'pipe:1',
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  micProcess.stderr.on('data', (chunk) => {
    const msg = chunk.toString().trim();
    if (msg && !msg.includes('ContinuityCamera')) {
      console.error(`[mic] ${msg}`);
    }
  });

  micProcess.stdout.on('data', (chunk) => {
    if (!ws || ws.readyState !== WebSocket.OPEN || !sessionCreated) return;
    ws.send(JSON.stringify({
      type: 'input_audio_buffer.append',
      audio: chunk.toString('base64'),
    }));
  });

  micProcess.on('error', (err) => {
    console.error('Microphone error:', err.message);
    console.error('Make sure ffmpeg is installed: brew install ffmpeg');
  });

  micProcess.on('close', () => { micProcess = null; });
}

// ── Cleanup ──
function cleanup() {
  if (micProcess) {
    try { micProcess.kill('SIGTERM'); } catch {}
    micProcess = null;
  }
  stopPlayback();
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.close();
  }
}

process.on('uncaughtException', (err) => {
  if (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED') return;
  console.error('Unexpected error:', err.message);
});

process.on('SIGINT', () => {
  console.log('\n\n👋 Ending voice session...');
  cleanup();
  process.exit(0);
});

process.on('SIGTERM', cleanup);

// ── Start ──
console.log('═══════════════════════════════════════════');
console.log('  OpenAI Realtime Voice + Claude Code');
console.log('  Audio-native conversation with coding');
console.log('═══════════════════════════════════════════');
console.log(`  Working directory: ${LAUNCH_CWD}`);

async function main() {
  if (resumeMode === 'new' && !hasContinue && resumeIdx === -1) {
    await pickSession();
  }
  connect();
}

main();
