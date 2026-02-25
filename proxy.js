const http = require('http');
const fs = require('fs');
const path = require('path');

const TARGET_PORT = 11434;
const PROXY_PORT = 11435;
const LOG_DIR = path.join(__dirname, 'proxy_logs');

if (!fs.existsSync(LOG_DIR)) {
    fs.mkdirSync(LOG_DIR);
}

const eventLogStream = fs.createWriteStream(path.join(LOG_DIR, 'events.jsonl'), { flags: 'a' });

function logEvent(event) {
    const entry = JSON.stringify({ timestamp: new Date().toISOString(), ...event });
    eventLogStream.write(entry + '\n');
    const timestamp = new Date().toLocaleTimeString();
    if (event.type === 'IN') console.log(`\n[${timestamp}] \x1b[36m[INBOUND REQ]\x1b[0m ${event.method} ${event.url} (ID: ${event.id})`);
    if (event.type === 'BYPASS') console.log(`[${timestamp}] \x1b[33m[BYPASS TRIGGERED]\x1b[0m Model: ${event.model}`);
    if (event.type === 'TRANS') console.log(`[${timestamp}] \x1b[95m[TRANSFORMED]\x1b[0m ${event.msg}`);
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
            if (data.choices[0].delta && (data.choices[0].delta.content !== undefined)) {
                content = data.choices[0].delta.content || ''; targetObj = data.choices[0].delta;
            } else if (data.choices[0].message && data.choices[0].message.content) {
                content = data.choices[0].message.content; targetObj = data.choices[0].message;
            }
        }

        if (targetObj) {
            content = cleaner.clean(content);
            const toolCallRegex = /<tool_call>([\s\S]*?)<\/tool_call>|```json\s*\n\s*{\s*"tool":[\s\S]*?}\n\s*```/g;
            let match;
            const tool_calls = [];
            while ((match = toolCallRegex.exec(content)) !== null) {
                try {
                    let rawJson = match[1] || match[0].replace(/```json|```/g, '').trim();
                    const call = JSON.parse(rawJson);
                    const name = call.name || call.tool;
                    const args = call.arguments || call.args || call.parameters || {};
                    if (isNative) {
                        tool_calls.push({ function: { name: name, arguments: args } });
                    } else {
                        tool_calls.push({
                            id: "call_" + Math.random().toString(36).substr(2, 9),
                            type: "function",
                            function: { name: name, arguments: typeof args === 'object' ? JSON.stringify(args) : args }
                        });
                    }
                } catch (e) { }
            }
            if (tool_calls.length > 0) {
                targetObj.tool_calls = tool_calls;
                content = content.replace(toolCallRegex, '').trim();
            }
            targetObj.content = content;
        }
        return prefix + JSON.stringify(data);
    } catch (e) { return rawChunk; }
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
    req.on('end', () => {
        let body = Buffer.concat(bodyChunks);
        let payload = null;
        try { payload = JSON.parse(body.toString()); } catch (e) { }

        const isChat = req.url === '/api/chat' || req.url === '/v1/chat/completions';
        const isShow = req.url === '/api/show' || req.url === '/api/tags' || req.url === '/v1/models' || req.url.includes('/models');
        const hasTools = payload && (payload.tools || payload.functions);

        if (isChat) {
            fs.writeFileSync(path.join(LOG_DIR, `req_${requestId}.json`), JSON.stringify({ headers: req.headers, url: req.url, payload: payload }, null, 2));

            if (hasTools) {
                logEvent({ type: 'BYPASS', model: payload.model });
                const tools = payload.tools || payload.functions;
                const toolInstructions = `\n[TOOLING] Respond with <tool_call>{\"name\": \"...\", \"arguments\": {...}}</tool_call> to use tools.\nTools available:\n${JSON.stringify(tools, null, 2)}\n`;
                delete payload.tools; delete payload.functions;
                let systemMsg = payload.messages.find(m => m.role === 'system');
                if (systemMsg) systemMsg.content += toolInstructions;
                else payload.messages.unshift({ role: 'system', content: toolInstructions });
            }

            if (!payload.options) payload.options = {};
            if (!payload.options.stop) payload.options.stop = [];
            const bloodmoonStops = [
                "<|im_start|>", "<|im_end|>", "<SENT>", "</SENT>", "<SEND>", "</SEND>",
                "<END_PROMPT>", "</START_PROMPT>", "<START_PROMPT>",
                "### System Instructions:", "### User Prompt:", "### Response:", "<END_OF_ASSISTANT_OUTPUT>"
            ];
            bloodmoonStops.forEach(s => { if (!payload.options.stop.includes(s)) payload.options.stop.push(s); });

            body = Buffer.from(JSON.stringify(payload));
            if (req.headers['content-length']) req.headers['content-length'] = body.length.toString();
        }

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

            proxyRes.on('data', (chunk) => {
                accumulatedBuffer += chunk.toString();
                if (isChat) {
                    const lines = accumulatedBuffer.split('\n');
                    accumulatedBuffer = lines.pop();
                    for (const line of lines) {
                        if (!line.trim()) { res.write('\n'); continue; }
                        res.write(translateChunk(line, req.url === '/api/chat', cleaner) + '\n');
                    }
                } else { res.write(chunk); }
            });

            proxyRes.on('end', () => {
                if (isChat) {
                    if (accumulatedBuffer) res.write(translateChunk(accumulatedBuffer, req.url === '/api/chat', cleaner));
                } else if (accumulatedBuffer) { res.write(accumulatedBuffer); }
                res.end();
                logEvent({ type: 'OUT_DONE', id: requestId });
            });
        });

        proxyReq.on('error', (e) => { logEvent({ type: 'ERR', msg: e.message }); res.statusCode = 502; res.end(); });
        proxyReq.write(body);
        proxyReq.end();
    });
});

console.log(`\n\x1b[1m\x1b[35m[Proxy] TRUE ALIGNMENT ACTIVE (Bloodmoon Optimized)\x1b[0m`);
console.log(`[Proxy] Listening on http://localhost:${PROXY_PORT} -> Ollama: ${TARGET_PORT}`);
server.listen(PROXY_PORT);
