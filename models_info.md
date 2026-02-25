# Suggested Models & Resources

This project was developed and tested using the following models and configurations.

## 🩸 Impish_Bloodmoon_12B

The primary focus of the protocol research. A high-persona image prompt optimizer and roleplay assistant.

- **Source**: [HuggingFace - SicariusSicariiStuff/Impish_Bloodmoon_12B](https://huggingface.co/SicariusSicariiStuff/Impish_Bloodmoon_12B)
- **Base Architecture**: Mistral Nemo 12B
- **Recommended Template**: ChatML
- **Key Characteristics**: Very low censorship, "wicked" personality, prone to template leakage (solved by this proxy).

## 🐬 Dolphin 3.0 Llama 3.1 8B

A reliable reference model for XML-based tool calling.

- **Source**: [HuggingFace - CognitiveComputations/Dolphin-3.0-Llama-3.1-8B](https://huggingface.co/cognitivecomputations/dolphin-3.0-llama-3.1-8b)
- **Base Architecture**: Llama 3.1 8B
- **Key Characteristics**: Uses `<tool_call>` tags natively (translated by this proxy).

## 📦 Training Tools

For those interested in how these models are tuned:
- [Roleplay Cards Collection](https://huggingface.co/SicariusSicariiStuff/Roleplay_Cards)
- [Adventure Cards Collection](https://huggingface.co/SicariusSicariiStuff/Adventure_Cards)
