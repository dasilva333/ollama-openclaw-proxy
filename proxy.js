const http = require('http');
const fs = require('fs');
const path = require('path');

const { spawn } = require('child_process');

const TARGET_PORT = 11434;
const PROXY_PORT = 11435;
const LOG_DIR = path.join(__dirname, 'proxy_logs');

// Models that support native tool calling — pass tools through unmodified
const NATIVE_TOOL_MODELS = ['qwen3', 'qwen2.5', 'llama3.1', 'llama3.2', 'llama3.3', 'mistral', 'command-r'];

// Parse CLI args
const turnHandlerArg = process.argv.find(arg => arg.startsWith('--turn-handler='));
const turnHandler = turnHandlerArg ? turnHandlerArg.split('=')[1] : null;



const targetChannelArg = process.argv.find(arg => arg.startsWith('--target-channel='));
const targetChannel = targetChannelArg ? targetChannelArg.split('=')[1] : null;

const telegramAccountArg = process.argv.find(arg => arg.startsWith('--telegram-account='));
const telegramAccount = telegramAccountArg ? telegramAccountArg.split('=')[1] : null;

// Reset dynamic generation state on startup
const STATE_FILE = path.join(__dirname, 'generation_state.json');
if (fs.existsSync(STATE_FILE)) {
    try { fs.unlinkSync(STATE_FILE); } catch (e) { }
}

if (turnHandler) {
    console.log(`[Proxy] Turn handler script identified: ${turnHandler}`);
    if (targetChannel) console.log(`[Proxy] Target Channel: ${targetChannel}`);
    if (telegramAccount) console.log(`[Proxy] Telegram Account: ${telegramAccount}`);
}

if (!fs.existsSync(LOG_DIR)) {
    fs.mkdirSync(LOG_DIR);
}

const eventLogStream = fs.createWriteStream(path.join(LOG_DIR, 'events.jsonl'), { flags: 'a' });
const TURNS_FILE = path.join(__dirname, 'turns.json');

// Initialize turns log and counter
let turnCounter = 0;
if (!fs.existsSync(TURNS_FILE)) {
    fs.writeFileSync(TURNS_FILE, JSON.stringify([], null, 2));
} else {
    try {
        const logs = JSON.parse(fs.readFileSync(TURNS_FILE, 'utf8'));
        if (logs.length > 0) {
            turnCounter = Math.max(...logs.map(l => l.turn || 0));
            console.log(`[Proxy] Resuming from Turn ${turnCounter}`);
        }
    } catch (e) {
        console.error('[Proxy] Error parsing turns.json for resume:', e.message);
    }
}

// ============================================================
// GENERATION GATE — Prevents request contention during image gen
// ============================================================
let generationGate = Promise.resolve(); // starts unlocked
let generationInProgress = false;
let gateResolve = null;

function lockGate() {
    if (generationInProgress) return; // already locked
    generationInProgress = true;
    generationGate = new Promise(resolve => { gateResolve = resolve; });
    logEvent({ type: 'GATE', msg: '🔒 Gate LOCKED — image generation in progress' });
}

function unlockGate() {
    generationInProgress = false;
    if (gateResolve) {
        gateResolve();
        gateResolve = null;
    }
    generationGate = Promise.resolve();
    logEvent({ type: 'GATE', msg: '🔓 Gate UNLOCKED — requests flowing' });
}
// ============================================================

function logEvent(event) {
    const entry = JSON.stringify({ timestamp: new Date().toISOString(), ...event });
    eventLogStream.write(entry + '\n');
    const timestamp = new Date().toLocaleTimeString();
    if (event.type === 'IN') console.log(`\n[${timestamp}] \x1b[36m[INBOUND REQ]\x1b[0m ${event.method} ${event.url} (ID: ${event.id})`);
    if (event.type === 'BYPASS') console.log(`[${timestamp}] \x1b[33m[BYPASS TRIGGERED]\x1b[0m Model: ${event.model}`);
    if (event.type === 'TRANS') console.log(`[${timestamp}] \x1b[95m[TRANSFORMED]\x1b[0m ${event.msg}`);
    if (event.type === 'GATE') console.log(`[${timestamp}] \x1b[93m[GATE]\x1b[0m ${event.msg}`);
    if (event.type === 'OUT_DONE') console.log(`[${timestamp}] \x1b[32m[STREAM FINISHED]\x1b[0m ID: ${event.id}\n`);
    if (event.type === 'ERR') console.error(`[${timestamp}] \x1b[31m[PROXY ERROR]\x1b[0m ${event.msg}`);
}

class StreamCleaner {
    constructor() {
        this.buffer = '';
        this.tags = [
            '<|im_start|>', '<|im_end|>',
            '<SENT>', '</SENT>', '<SEND>', '</SEND>',
            'Here\'s your AI-generated content:', 'Here is your AI-generated content:',
            '<END_PROMPT>', '</END_PROMPT>', '<START_PROMPT>', '</START_PROMPT>',
            '<CONSISTENT_HEADING>', '<END_OF_ASSISTANT_OUTPUT>',
            '### Response:', '### Response', '### Context:', '### Context',
            'Assistant Output:', '### System Instructions:', '### User Prompt:'
        ];
    }

    clean(text) {
        this.buffer += text;
        let cleaned = '';
        while (this.buffer.length > 0) {
            let foundTag = false;
            let earliestTagIdx = Infinity;
            let matchedTag = null;
            for (const tag of this.tags) {
                const idx = this.buffer.toLowerCase().indexOf(tag.toLowerCase());
                if (idx !== -1 && idx < earliestTagIdx) {
                    earliestTagIdx = idx; matchedTag = tag; foundTag = true;
                }
            }
            if (foundTag) {
                cleaned += this.buffer.substring(0, earliestTagIdx);
                this.buffer = this.buffer.substring(earliestTagIdx + matchedTag.length);
                logEvent({ type: 'TRANS', msg: `Stripped tag: ${matchedTag}` });
                continue;
            }
            let maxSafeLength = this.buffer.length;
            const markerChars = ['<', '#', 'A', 'E', '/', ' ', '|', 'H'];
            for (const tag of this.tags) {
                for (let i = 1; i < tag.length; i++) {
                    const partial = tag.substring(0, i);
                    if (this.buffer.toLowerCase().endsWith(partial.toLowerCase())) {
                        if (markerChars.includes(partial[0].toUpperCase()) || partial.length > 3) {
                            maxSafeLength = Math.min(maxSafeLength, this.buffer.length - i);
                        }
                    }
                }
            }
            cleaned += this.buffer.substring(0, maxSafeLength);
            this.buffer = this.buffer.substring(maxSafeLength);
            break;
        }
        return cleaned;
    }

    flush() {
        const out = this.buffer;
        this.buffer = '';
        return out;
    }
}

function translateChunk(rawChunk, isNative, cleaner) {
    let prefix = "";
    let jsonStr = rawChunk;
    if (!isNative && rawChunk.startsWith("data: ")) {
        prefix = "data: ";
        jsonStr = rawChunk.substring(6).trim();
    }
    if (jsonStr === "[DONE]") return rawChunk;

    try {
        const data = JSON.parse(jsonStr);
        let content = '';
        let targetObj = null;

        if (isNative && data.message && (data.message.content !== undefined)) {
            content = data.message.content; targetObj = data.message;
        } else if (!isNative && data.choices && data.choices[0]) {
            if (data.choices[0].delta) {
                content = data.choices[0].delta.content || '';
                targetObj = data.choices[0].delta;
            } else if (data.choices[0].message) {
                content = data.choices[0].message.content || '';
                targetObj = data.choices[0].message;
            }
        }

        // Handle OpenAI-style Content Arrays (e.g. [{type: 'text', text: '...'}] )
        let isArrayContent = Array.isArray(content);
        let originalContentArray = isArrayContent ? content : null;
        if (isArrayContent) {
            content = originalContentArray
                .filter(item => item.type === 'text')
                .map(item => item.text)
                .join('\n');
        }

        if (targetObj) {
            // Support 'reasoning' field if present (qwen3 style)
            if (targetObj.reasoning && !targetObj.content) {
                // Optionally move reasoning to content for legacy UIs if needed, 
                // but for now we just leave it so OpenClaw can see it if it supports it.
            }

            content = cleaner.clean(content);

            // ── LENIENT TOOL-CALL EXTRACTION ──
            // 1. Match ANY triple-backtick block (with or without language tag)
            // 2. Also match <tool_call> tags
            const codeBlockRegex = /<tool_call>([\s\S]*?)<\/tool_call>|```(?:\w*)\s*\n([\s\S]*?)```/g;
            let extractedToolCall = null;
            let matchToStrip = null;

            let match;
            while ((match = codeBlockRegex.exec(content)) !== null) {
                const raw = (match[1] || match[2] || '').trim();
                if (!raw) continue;

                try {
                    let parsed = JSON.parse(raw);

                    // If it's an array, just take the first element
                    if (Array.isArray(parsed)) parsed = parsed[0];
                    if (!parsed || typeof parsed !== 'object') continue;

                    // Try to find a tool name from any reasonable key
                    const name = parsed.name || parsed.tool
                        || (typeof parsed.function === 'string' ? parsed.function : null)
                        || (parsed.function && parsed.function.name ? parsed.function.name : null);
                    if (!name) continue;

                    // Try to find arguments from any reasonable key
                    let args = parsed.arguments || parsed.args || parsed.parameters
                        || (parsed.function && parsed.function.arguments ? parsed.function.arguments : {});

                    // Sanitize double-wrapped quotes in string args
                    if (args && typeof args === 'object') {
                        for (const key in args) {
                            if (typeof args[key] === 'string') {
                                args[key] = args[key].replace(/^"|"$/g, '');
                            }
                        }
                    }

                    const stringifiedArgs = typeof args === 'object' ? JSON.stringify(args) : args;

                    if (isNative) {
                        extractedToolCall = { function: { name, arguments: stringifiedArgs } };
                    } else {
                        extractedToolCall = {
                            id: "call_" + Math.random().toString(36).substr(2, 9),
                            type: "function",
                            function: { name, arguments: stringifiedArgs }
                        };
                    }
                    matchToStrip = match[0]; // remember the full match so we can strip it
                    break; // only take the FIRST valid tool call block
                } catch (e) { /* not valid JSON, skip this block */ }
            }

            if (extractedToolCall) {
                targetObj.tool_calls = [extractedToolCall];

                // Strip the code block but KEEP any surrounding text (her RP flavor, etc.)
                content = content.replace(matchToStrip, '').trim();

                // Set finish_reason so OpenClaw knows to execute the tool
                if (!isNative && data.choices && data.choices[0]) {
                    data.choices[0].finish_reason = "tool_calls";
                }
            }

            // Restore array structure if that's what we started with
            if (originalContentArray) {
                const textIdx = originalContentArray.findIndex(item => item.type === 'text');
                if (textIdx !== -1) {
                    originalContentArray[textIdx].text = content;
                    targetObj.content = originalContentArray;
                } else {
                    targetObj.content = [{ type: 'text', text: content }];
                }
            } else {
                targetObj.content = content;
            }
        }
        return prefix + JSON.stringify(data);
    } catch (e) { return rawChunk; }
}

// ============================================================
// REQUEST HANDLER — Now async to support the generation gate
// ============================================================
function forwardRequest(req, res, body, payload, isChat, isShow, requestId, currentTurn, userPrompt) {
    const proxyReq = http.request({
        hostname: '127.0.0.1', port: TARGET_PORT, path: req.url, method: req.method, headers: req.headers
    }, (proxyRes) => {
        logEvent({ type: 'RES_BACK', id: requestId, status: proxyRes.statusCode });
        let resHeaders = { ...proxyRes.headers };

        if (isShow) {
            let chunks = [];
            proxyRes.on('data', c => chunks.push(c));
            proxyRes.on('end', () => {
                let data;
                try {
                    data = JSON.parse(Buffer.concat(chunks).toString());
                    const inject = (obj) => {
                        if (!obj.capabilities) obj.capabilities = [];
                        if (!obj.capabilities.includes('tools')) obj.capabilities.push('tools');
                    };
                    if (req.url === '/api/show') inject(data);
                    if (data.data) data.data.forEach(m => inject(m));
                    if (data.models) data.models.forEach(m => inject(m));
                    const out = JSON.stringify(data);
                    resHeaders['content-length'] = Buffer.byteLength(out).toString();
                    res.writeHead(proxyRes.statusCode, resHeaders); res.write(out); res.end();
                } catch (e) {
                    res.writeHead(proxyRes.statusCode, resHeaders); res.write(Buffer.concat(chunks)); res.end();
                }
            });
            return;
        }

        if (isChat) delete resHeaders['content-length'];
        res.writeHead(proxyRes.statusCode, resHeaders);

        const cleaner = new StreamCleaner();
        let accumulatedBuffer = '';
        let assistantResponseContent = '';
        let deferredDone = null; // Hold [DONE] so we can inject tag before it

        proxyRes.on('data', (chunk) => {
            accumulatedBuffer += chunk.toString();
            if (isChat) {
                const lines = accumulatedBuffer.split('\n');
                accumulatedBuffer = lines.pop();
                for (const line of lines) {
                    if (!line.trim()) { res.write('\n'); continue; }

                    // Defer [DONE] so photo tag can be injected before it
                    if (line.trim() === 'data: [DONE]') {
                        deferredDone = line;
                        continue;
                    }

                    // For native Ollama, check if this is the final done:true chunk
                    try {
                        const peek = JSON.parse(line);
                        if (peek.done === true) {
                            deferredDone = line;
                            continue;
                        }
                    } catch (_) { }

                    const transformed = translateChunk(line, req.url === '/api/chat', cleaner);
                    res.write(transformed + '\n');

                    // Extract content for turns.json
                    try {
                        const data = JSON.parse(line.startsWith('data: ') ? line.substring(6) : line);
                        if (data.message && data.message.content) assistantResponseContent += data.message.content;
                        else if (data.choices && data.choices[0] && data.choices[0].delta && data.choices[0].delta.content) assistantResponseContent += data.choices[0].delta.content;
                        else if (data.response) assistantResponseContent += data.response;
                    } catch (e) { }
                }
            } else { res.write(chunk); }
        });

        proxyRes.on('end', () => {
            if (isChat) {
                if (accumulatedBuffer) res.write(translateChunk(accumulatedBuffer, req.url === '/api/chat', cleaner));

                // ── END-OF-STREAM TOOL-CALL DETECTION ──
                // The per-chunk regex can't catch tool calls because the JSON is
                // split across many tiny SSE chunks. So we scan the FULL accumulated
                // content here and inject a synthetic tool_calls chunk if found.
                const fullContent = assistantResponseContent;
                const codeBlockRegex = /<tool_call>([\s\S]*?)<\/tool_call>|```(?:\w*)\s*\n([\s\S]*?)```/g;
                let toolMatch;
                let extractedToolCall = null;

                while ((toolMatch = codeBlockRegex.exec(fullContent)) !== null) {
                    const raw = (toolMatch[1] || toolMatch[2] || '').trim();
                    if (!raw) continue;
                    try {
                        let parsed = JSON.parse(raw);
                        if (Array.isArray(parsed)) parsed = parsed[0];
                        if (!parsed || typeof parsed !== 'object') continue;

                        const name = parsed.name || parsed.tool
                            || (typeof parsed.function === 'string' ? parsed.function : null)
                            || (parsed.function && parsed.function.name ? parsed.function.name : null);
                        if (!name) continue;

                        let args = parsed.arguments || parsed.args || parsed.parameters
                            || (parsed.function && parsed.function.arguments ? parsed.function.arguments : {});
                        if (args && typeof args === 'object') {
                            for (const key in args) {
                                if (typeof args[key] === 'string') {
                                    args[key] = args[key].replace(/^"|"$/g, '');
                                }
                            }
                        }
                        const stringifiedArgs = typeof args === 'object' ? JSON.stringify(args) : args;

                        extractedToolCall = {
                            id: "call_" + Math.random().toString(36).substr(2, 9),
                            type: "function",
                            function: { name, arguments: stringifiedArgs }
                        };
                        break; // first valid match only
                    } catch (e) { /* not valid JSON */ }
                }

                if (extractedToolCall) {
                    logEvent({ type: 'TRANS', msg: `🔧 Tool call detected at end-of-stream: ${extractedToolCall.function.name}(${extractedToolCall.function.arguments})` });

                    // Inject a synthetic SSE chunk with the tool_calls field
                    const isNativeApi = req.url === '/api/chat';
                    if (isNativeApi) {
                        // Ollama native format
                        const syntheticChunk = JSON.stringify({
                            message: { role: 'assistant', content: '', tool_calls: [extractedToolCall] },
                            done: false
                        });
                        res.write(syntheticChunk + '\n');
                    } else {
                        // OpenAI format
                        const syntheticChunk = JSON.stringify({
                            id: "chatcmpl-toolcall",
                            object: "chat.completion.chunk",
                            created: Math.floor(Date.now() / 1000),
                            model: "proxy-injected",
                            choices: [{
                                index: 0,
                                delta: { role: 'assistant', content: '', tool_calls: [{ ...extractedToolCall, index: 0 }] },
                                finish_reason: "tool_calls"
                            }]
                        });
                        res.write(`data: ${syntheticChunk}\n\n`);
                    }
                }

                // NOW send the deferred [DONE] / done:true
                if (deferredDone) {
                    res.write(deferredDone + '\n');
                }

                // Finalize turns.json log for this turn
                try {
                    const logs = JSON.parse(fs.readFileSync(TURNS_FILE, 'utf8'));
                    logs.push({
                        response: assistantResponseContent.trim(),
                        prompt: userPrompt,
                        turn: turnCounter
                    });
                    fs.writeFileSync(TURNS_FILE, JSON.stringify(logs, null, 2));

                    // Invoke external handler if present
                    if (turnHandler) {
                        const handlerArgs = [path.resolve(turnHandler), String(turnCounter)];
                        if (targetChannel) handlerArgs.push(`--targetChannel=${targetChannel}`);
                        if (telegramAccount) handlerArgs.push(`--account=${telegramAccount}`);

                        logEvent({ type: 'TRANS', msg: `Invoking handler: node ${handlerArgs.join(' ')}` });

                        // Lock the gate BEFORE spawning
                        lockGate();

                        const child = spawn('node', handlerArgs, { stdio: ['ignore', 'pipe', 'pipe'] });

                        // Stream child output in real-time
                        child.stdout.on('data', (data) => {
                            data.toString().trim().split('\n').forEach(line => {
                                if (line) console.log(`[Handler] ${line}`);
                            });
                        });
                        child.stderr.on('data', (data) => {
                            data.toString().trim().split('\n').forEach(line => {
                                if (line) console.error(`[Handler] ${line}`);
                            });
                        });

                        child.on('close', (code) => {
                            logEvent({ type: 'GATE', msg: `✅ Generation complete for Turn ${currentTurn} (exit ${code})` });
                            unlockGate();
                        });
                    }
                } catch (e) { console.error('Turn log error:', e); }
            } else if (accumulatedBuffer) { res.write(accumulatedBuffer); }
            res.end();
            logEvent({ type: 'OUT_DONE', id: requestId });
        });
    });

    proxyReq.on('error', (e) => { logEvent({ type: 'ERR', msg: e.message }); res.statusCode = 502; res.end(); });
    proxyReq.write(body);
    proxyReq.end();
}

const server = http.createServer((req, res) => {
    if (req.url === '/_health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
    }

    const requestId = Date.now();
    logEvent({ type: 'IN', method: req.method, url: req.url, id: requestId });

    let bodyChunks = [];
    req.on('data', (chunk) => bodyChunks.push(chunk));
    req.on('end', async () => {
        let body = Buffer.concat(bodyChunks);
        let payload = null;
        try { payload = JSON.parse(body.toString()); } catch (e) { }

        const isChat = req.url === '/api/chat' || req.url === '/v1/chat/completions';
        const isShow = req.url === '/api/show' || req.url === '/api/tags' || req.url === '/v1/models' || req.url.includes('/models');
        const hasTools = payload && (payload.tools || payload.functions);

        // ====== GATE CHECK ======
        if (isChat && generationInProgress) {
            logEvent({ type: 'GATE', msg: `⏳ Holding Turn ${turnCounter} — waiting for Turn ${turnCounter - 1} generation...` });
            await generationGate;
            logEvent({ type: 'GATE', msg: `🚀 Release Turn ${turnCounter} — generation finished` });
        }
        // ========================

        if (isChat) {
            turnCounter++;

            // Log RAW inbound request
            const rawLogPath = path.join(LOG_DIR, `req_${requestId}_raw.json`);
            fs.writeFileSync(rawLogPath, JSON.stringify({ headers: req.headers, url: req.url, payload: payload }, null, 2));

            if (hasTools) {
                const modelName = (payload.model || '').toLowerCase();
                const isNativeToolModel = NATIVE_TOOL_MODELS.some(m => modelName.includes(m));

                if (isNativeToolModel) {
                    // Native tool-calling model: pass tools through UNMODIFIED
                    logEvent({ type: 'TRANS', msg: `Native tool passthrough for model: ${payload.model}` });
                } else {
                    // Legacy/hacky model: strip tools and inject text instructions
                    logEvent({ type: 'BYPASS', model: payload.model });
                    const tools = payload.tools || payload.functions;
                    const toolInstructions = `\n[TOOLING] Respond with <tool_call>{\"name\": \"...\", \"arguments\": {...}}</tool_call> to use tools.\nTools available:\n${JSON.stringify(tools, null, 2)}\n`;
                    delete payload.tools; delete payload.functions;
                    let systemMsg = payload.messages.find(m => m.role === 'system');
                    if (systemMsg) systemMsg.content += toolInstructions;
                    else payload.messages.unshift({ role: 'system', content: toolInstructions });
                }
            }

            if (!payload.options) payload.options = {};
            if (!payload.options.stop) payload.options.stop = [];
            const bloodmoonStops = [
                "<|im_start|>", "<|im_end|>", "<SENT>", "</SENT>", "<SEND>", "</SEND>",
                "<END_PROMPT>", "</START_PROMPT>", "<START_PROMPT>",
                "### System Instructions:", "### User Prompt:", "### Response:", "<END_OF_ASSISTANT_OUTPUT>"
            ];
            bloodmoonStops.forEach(s => { if (!payload.options.stop.includes(s)) payload.options.stop.push(s); });

            // Log MODIFIED outbound request (what actually hits Ollama)
            const modLogPath = path.join(LOG_DIR, `req_${requestId}_mod.json`);
            fs.writeFileSync(modLogPath, JSON.stringify(payload, null, 2));

            body = Buffer.from(JSON.stringify(payload));
            if (req.headers['content-length']) req.headers['content-length'] = body.length.toString();

            // Extract user prompt for handler
            const userMsg = payload.messages.filter(m => m.role === 'user').pop();
            const userPrompt = userMsg ? userMsg.content : '';

            forwardRequest(req, res, body, payload, isChat, isShow, requestId, turnCounter, userPrompt);
        } else {
            forwardRequest(req, res, body, payload, isChat, isShow, requestId, turnCounter, '');
        }
    });
});

console.log(`\n\x1b[1m\x1b[35m[Proxy] BLOODMOON PROXY v2 — Generation Gate Active\x1b[0m`);
console.log(`[Proxy] Listening on http://localhost:${PROXY_PORT} -> Ollama: ${TARGET_PORT}`);
server.listen(PROXY_PORT);
