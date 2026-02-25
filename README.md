# Ollama Tool-Bypass Proxy for OpenClaw

A high-fidelity implementation of a "Shim" proxy that enables tool-calling capabilities for models that Ollama natively gates (like `impish-bloodmoon` and `dolphin3-llama3.1`). It translates XML/Markdown tool calls from the model back into standard OpenAI-compatible JSON responses that OpenClaw and other clients expect.

## ✨ Features

- **Tool-Call Translation**: Converts `<tool_call>` tags (Dolphin-style) and hybrid Markdown blocks (Bloodmoon-style) into valid OpenAI JSON.
- **Stateful Tag Cleaning**: Strains out internal template markers (e.g., `<START_PROMPT>`, `### Response`) that often leak into streaming chunks.
- **Stop Sequence Injection**: Automatically hardens the model boundaries by injecting model-specific `stop` sequences.
- **Capability Spoofing**: Forces Ollama to signal "tools" support to the client, keeping the UI buttons active.
- **Support for Bloodmoon & Dolphin**: Specially tuned for **Impish_Bloodmoon_12B** (ChatML) and **Dolphin3-Llama3.1**.

## 🚀 Quick Start

1.  **Start the Proxy**:
    ```powershell
    node .\proxy.js
    ```
    The proxy will listen on `http://localhost:11435` and forward requests to your local Ollama instance on `11434`.

2.  **Configure your Client (OpenClaw)**:
    - Base URL: `http://localhost:11435`
    - API Key: `ollama` (or any string)

3.  **Check Health**:
    Verify the proxy is alive at `http://localhost:11435/_health`.

## 📦 Reference Files

- `proxy.js`: The main proxy implementation.
- `bloodmoon.modelfile`: A corrected Modelfile for Bloodmoon using proper **ChatML** alignment.
- `models_info.md`: Links to the suggested models and training data.

---
*Created by Richard Pinedo as part of the Bloodmoon Protocol Research.*
