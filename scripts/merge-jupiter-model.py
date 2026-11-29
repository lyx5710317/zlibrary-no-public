"""Export the text-only Jupiter checkpoint for the pinned llama.cpp converter."""

import argparse
from pathlib import Path

import torch
from peft import PeftModel
from transformers import AutoTokenizer, Qwen3_5ForCausalLM


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base", type=Path)
    parser.add_argument("adapter", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    args.output.mkdir(parents=True)

    base = Qwen3_5ForCausalLM.from_pretrained(
        args.base, local_files_only=True, use_safetensors=True, dtype=torch.bfloat16,
        attn_implementation="sdpa",
    )
    with torch.inference_mode():
        model = PeftModel.from_pretrained(base, args.adapter, local_files_only=True).eval()
        merged = model.merge_and_unload(safe_merge=True)
        merged.save_pretrained(args.output, safe_serialization=True)
    tokenizer = AutoTokenizer.from_pretrained(args.base, local_files_only=True)
    tokenizer.save_pretrained(args.output)


if __name__ == "__main__":
    main()
