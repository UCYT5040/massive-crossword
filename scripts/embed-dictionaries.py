# /// script
# requires-python = "==3.11.*"
# dependencies = [
#   "torch",
#   "transformers",
#   "numpy",
# ]
# ///

from __future__ import annotations

import argparse
import contextlib
import csv
import hashlib
import json
import os
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np
import torch
from huggingface_hub import hf_hub_download
from transformers import AutoModel, AutoTokenizer

TEXT_FORMAT = "{term}: {clue}"


def load_dotenv(path: Path = Path(".env")) -> None:
	if not path.is_file():
		return
	for raw_line in path.read_text(encoding="utf-8").splitlines():
		line = raw_line.strip()
		if not line or line.startswith("#") or "=" not in line:
			continue
		key, value = line.split("=", 1)
		key = key.strip()
		if key.startswith("export "):
			key = key[7:].strip()
		value = value.strip()
		if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
			value = value[1:-1]
		if key:
			os.environ.setdefault(key, value)


def parse_args() -> argparse.Namespace:
	parser = argparse.ArgumentParser(
		description="Generate local vector embeddings for dictionary CSV files."
	)
	parser.add_argument(
		"--retry",
		action="store_true",
		help="Recompute embeddings from scratch even if already complete or partially embedded.",
	)
	parser.add_argument(
		"--dictionaries-dir",
		type=Path,
		default=Path("./dictionaries"),
		help="Directory containing dictionary CSV files (default: ./dictionaries).",
	)
	parser.add_argument(
		"-d",
		"--dictionary",
		nargs="*",
		default=None,
		help="Optional dictionary name(s) or filename(s) to process (e.g. dictionary1 or dictionary1.csv).",
	)
	parser.add_argument(
		"--model",
		type=str,
		default=os.environ.get("EMBEDDING_MODEL", "BAAI/bge-small-en-v1.5"),
		help="HuggingFace embedding model ID (default: BAAI/bge-small-en-v1.5 or EMBEDDING_MODEL).",
	)
	parser.add_argument(
		"--max-length",
		type=int,
		default=512,
		help="Maximum token length per entry (default: 512).",
	)
	parser.add_argument(
		"--max-batch-size",
		type=int,
		default=128,
		help="Maximum number of entries per GPU forward pass (default: 128).",
	)
	parser.add_argument(
		"--token-budget",
		type=int,
		default=16384,
		help="Target padded token budget per GPU batch (default: 16384).",
	)
	parser.add_argument(
		"--checkpoint-size",
		type=int,
		default=2048,
		help="Rows processed per disk checkpoint (default: 2048).",
	)
	parser.add_argument(
		"--device",
		choices=["auto", "cuda", "cpu"],
		default="auto",
		help="Compute device (default: auto).",
	)
	parser.add_argument(
		"--fp32",
		action="store_true",
		help="Disable FP16 autocast on CUDA and run in full FP32.",
	)
	return parser.parse_args()


def sha256_file(path: Path) -> str:
	h = hashlib.sha256()
	with path.open("rb") as f:
		while chunk := f.read(1024 * 1024):
			h.update(chunk)
	return h.hexdigest()


def load_dictionary_texts(csv_path: Path) -> list[str]:
	csv.field_size_limit(sys.maxsize)
	texts: list[str] = []
	with csv_path.open("r", encoding="utf-8", newline="") as f:
		reader = csv.reader(f)
		for row in reader:
			if not row or all(cell == "" for cell in row):
				continue
			term = row[0].strip()
			clue = row[1].strip() if len(row) > 1 else ""
			texts.append(f"{term}: {clue}" if clue else term)
	return texts


def discover_dictionaries(dict_dir: Path, filters: list[str] | None) -> list[Path]:
	if not dict_dir.is_dir():
		raise FileNotFoundError(f"Dictionaries directory not found: {dict_dir}")

	all_csvs = sorted(
		p for p in dict_dir.glob("*.csv") if not p.name.endswith(".embeddings.csv")
	)
	if not filters:
		return all_csvs

	by_name = {p.name: p for p in all_csvs}
	by_stem = {p.stem: p for p in all_csvs}
	selected: list[Path] = []
	seen: set[Path] = set()
	for raw_filter in filters:
		name = Path(raw_filter).name
		match = by_name.get(name) or by_stem.get(name) or by_stem.get(Path(name).stem)
		if match is None:
			raise FileNotFoundError(
				f"Requested dictionary '{raw_filter}' not found in {dict_dir}"
			)
		if match not in seen:
			seen.add(match)
			selected.append(match)
	return selected


def read_meta(meta_path: Path) -> dict[str, Any] | None:
	if not meta_path.is_file():
		return None
	try:
		data = json.loads(meta_path.read_text(encoding="utf-8"))
	except (OSError, json.JSONDecodeError):
		return None
	return data if isinstance(data, dict) else None


def write_meta_atomic(meta_path: Path, meta: dict[str, Any]) -> None:
	tmp_path = meta_path.with_suffix(".json.tmp")
	payload = json.dumps(meta, indent="\t") + "\n"
	with tmp_path.open("w", encoding="utf-8", newline="\n") as f:
		f.write(payload)
		f.flush()
		os.fsync(f.fileno())
	os.replace(tmp_path, meta_path)


def make_meta(
	*,
	source_file: str,
	source_sha256: str,
	model_name: str,
	dimensions: int,
	total_rows: int,
	embedded_rows: int,
	complete: bool,
) -> dict[str, Any]:
	return {
		"version": 1,
		"sourceFile": source_file,
		"sourceSha256": source_sha256,
		"model": model_name,
		"dimensions": dimensions,
		"dtype": "float32",
		"endianness": "little",
		"normalized": True,
		"textFormat": TEXT_FORMAT,
		"totalRows": total_rows,
		"embeddedRows": embedded_rows,
		"complete": complete,
	}


def can_fast_skip(
	meta: dict[str, Any] | None,
	bin_path: Path,
	*,
	source_file: str,
	source_sha256: str,
	model_name: str,
	total_rows: int,
) -> bool:
	if meta is None or not bin_path.is_file():
		return False
	dims = meta.get("dimensions")
	if not isinstance(dims, int) or dims < 0 or (total_rows > 0 and dims == 0):
		return False
	if (
		meta.get("version") != 1
		or meta.get("sourceFile") != source_file
		or meta.get("sourceSha256") != source_sha256
		or meta.get("model") != model_name
		or meta.get("dtype") != "float32"
		or meta.get("endianness") != "little"
		or meta.get("normalized") is not True
		or meta.get("textFormat") != TEXT_FORMAT
		or meta.get("totalRows") != total_rows
		or meta.get("embeddedRows") != total_rows
		or meta.get("complete") is not True
	):
		return False
	expected_bytes = total_rows * dims * 4
	return bin_path.stat().st_size == expected_bytes


def detect_pooling_mode(model_name: str) -> str:
	try:
		pooling_cfg_path = hf_hub_download(model_name, "1_Pooling/config.json")
		cfg = json.loads(Path(pooling_cfg_path).read_text(encoding="utf-8"))
		if cfg.get("pooling_mode_cls_token"):
			return "cls"
		if cfg.get("pooling_mode_mean_tokens"):
			return "mean"
	except Exception:
		pass
	return "cls" if "bge" in model_name.lower() else "mean"


def resolve_device(requested: str) -> torch.device:
	if requested == "cuda":
		if not torch.cuda.is_available():
			raise RuntimeError("CUDA requested via --device cuda, but torch.cuda.is_available() is False.")
		return torch.device("cuda")
	if requested == "cpu":
		return torch.device("cpu")
	if torch.cuda.is_available():
		return torch.device("cuda")
	print(
		"Warning: CUDA is unavailable; falling back to CPU. Embedding will be significantly slower.",
		file=sys.stderr,
	)
	return torch.device("cpu")


class Embedder:
	def __init__(
		self,
		model_name: str,
		device: torch.device,
		max_length: int,
		use_fp16: bool,
	) -> None:
		self.model_name = model_name
		self.device = device
		self.use_fp16 = use_fp16 and device.type == "cuda"
		self.pooling_mode = detect_pooling_mode(model_name)

		print(
			f"Loading model '{model_name}' on {device.type}"
			+ (f" ({torch.cuda.get_device_name(0)})" if device.type == "cuda" else "")
			+ f" [pooling={self.pooling_mode}, fp16={self.use_fp16}]..."
		)
		self.tokenizer = AutoTokenizer.from_pretrained(model_name, use_fast=True)
		self.model = AutoModel.from_pretrained(model_name)
		self.model.eval()
		self.model.to(device)

		model_max_len = getattr(self.model.config, "max_position_embeddings", max_length)
		if isinstance(model_max_len, int) and model_max_len > 0:
			self.max_length = min(max_length, model_max_len)
		else:
			self.max_length = max_length

		hidden_size = getattr(self.model.config, "hidden_size", None)
		if isinstance(hidden_size, int) and hidden_size > 0:
			self.dimensions = hidden_size
		else:
			probe = self._forward_batch([[self.tokenizer.cls_token_id or 101]])
			self.dimensions = int(probe.shape[1])

	def _pool(self, last_hidden_state: torch.Tensor, attention_mask: torch.Tensor) -> torch.Tensor:
		if self.pooling_mode == "cls":
			return last_hidden_state[:, 0]
		mask = attention_mask.unsqueeze(-1).type_as(last_hidden_state)
		summed = (last_hidden_state * mask).sum(dim=1)
		denom = mask.sum(dim=1).clamp(min=1e-9)
		return summed / denom

	def _forward_batch(self, batch_ids: list[list[int]]) -> np.ndarray:
		pad_mult = 8 if self.max_length % 8 == 0 else None
		batch = self.tokenizer.pad(
			{"input_ids": batch_ids},
			padding=True,
			pad_to_multiple_of=pad_mult,
			return_tensors="pt",
		)
		non_blocking = self.device.type == "cuda"
		input_ids = batch["input_ids"].to(self.device, non_blocking=non_blocking)
		attention_mask = batch["attention_mask"].to(self.device, non_blocking=non_blocking)
		model_inputs: dict[str, torch.Tensor] = {
			"input_ids": input_ids,
			"attention_mask": attention_mask,
		}
		if "token_type_ids" in batch:
			model_inputs["token_type_ids"] = batch["token_type_ids"].to(
				self.device, non_blocking=non_blocking
			)

		amp_ctx = (
			torch.amp.autocast("cuda", dtype=torch.float16)
			if self.use_fp16
			else contextlib.nullcontext()
		)
		with torch.inference_mode(), amp_ctx:
			outputs = self.model(**model_inputs)
			pooled = self._pool(outputs.last_hidden_state, attention_mask)
			normalized = torch.nn.functional.normalize(pooled.float(), p=2, dim=1)

		vecs = normalized.cpu().numpy().astype("<f4", copy=False)
		if not np.isfinite(vecs).all():
			raise RuntimeError(
				"Non-finite embedding values detected (try --fp32 if this persists)."
			)
		return vecs

	def embed_chunk(
		self,
		texts: list[str],
		max_batch_size: int,
		token_budget: int,
	) -> tuple[np.ndarray, int]:
		encoded = self.tokenizer(
			texts,
			padding=False,
			truncation=True,
			max_length=self.max_length,
			return_attention_mask=False,
			return_token_type_ids=False,
		)
		input_ids_list: list[list[int]] = encoded["input_ids"]
		sorted_indices = sorted(
			range(len(texts)), key=lambda i: len(input_ids_list[i]), reverse=True
		)

		out = np.empty((len(texts), self.dimensions), dtype="<f4")
		current_budget = max(token_budget, self.max_length)

		pos = 0
		n = len(sorted_indices)
		while pos < n:
			first_len = len(input_ids_list[sorted_indices[pos]])
			end = pos + 1
			while end < n and (end - pos) < max_batch_size:
				next_count = end - pos + 1
				if next_count * first_len > current_budget:
					break
				end += 1

			sub_indices = sorted_indices[pos:end]
			batch_ids = [input_ids_list[idx] for idx in sub_indices]
			try:
				vecs = self._forward_batch(batch_ids)
			except torch.cuda.OutOfMemoryError:
				torch.cuda.empty_cache()
				if len(sub_indices) == 1:
					raise
				current_budget = max(self.max_length, current_budget // 2)
				half = max(1, len(sub_indices) // 2)
				sub_indices = sub_indices[:half]
				batch_ids = [input_ids_list[idx] for idx in sub_indices]
				vecs = self._forward_batch(batch_ids)
				end = pos + half

			for row_i, orig_idx in enumerate(sub_indices):
				out[orig_idx] = vecs[row_i]
			pos = end

		return out, current_budget


def describe_restart_reason(
	meta: dict[str, Any] | None,
	bin_path: Path,
	*,
	source_sha256: str,
	model_name: str,
	dimensions: int,
) -> str:
	if meta is None:
		return "missing or unreadable metadata"
	if not bin_path.is_file():
		return "missing embeddings binary"
	if meta.get("version") != 1 or meta.get("dtype") != "float32":
		return "incompatible embedding format"
	if meta.get("textFormat") != TEXT_FORMAT:
		return "text format changed"
	if meta.get("sourceSha256") != source_sha256:
		return "source CSV changed"
	if meta.get("model") != model_name:
		return f"model changed ({meta.get('model')} -> {model_name})"
	if meta.get("dimensions") != dimensions:
		return f"dimensions changed ({meta.get('dimensions')} -> {dimensions})"
	return "incomplete metadata"


def process_dictionary(
	csv_path: Path,
	*,
	args: argparse.Namespace,
	embedder_holder: list[Embedder | None],
) -> None:
	stem = csv_path.stem
	bin_path = csv_path.with_name(f"{stem}.embeddings.bin")
	meta_path = csv_path.with_name(f"{stem}.embeddings.meta.json")

	source_sha256 = sha256_file(csv_path)
	texts = load_dictionary_texts(csv_path)
	total_rows = len(texts)
	existing_meta = read_meta(meta_path)

	if not args.retry and can_fast_skip(
		existing_meta,
		bin_path,
		source_file=csv_path.name,
		source_sha256=source_sha256,
		model_name=args.model,
		total_rows=total_rows,
	):
		print(f"[{csv_path.name}] Already complete ({total_rows} rows) — skipping.")
		return

	if embedder_holder[0] is None:
		device = resolve_device(args.device)
		embedder_holder[0] = Embedder(
			model_name=args.model,
			device=device,
			max_length=args.max_length,
			use_fp16=not args.fp32,
		)
	embedder = embedder_holder[0]
	dims = embedder.dimensions
	row_bytes = dims * 4

	if total_rows == 0:
		bin_path.write_bytes(b"")
		write_meta_atomic(
			meta_path,
			make_meta(
				source_file=csv_path.name,
				source_sha256=source_sha256,
				model_name=args.model,
				dimensions=dims,
				total_rows=0,
				embedded_rows=0,
				complete=True,
			),
		)
		print(f"[{csv_path.name}] Empty CSV — wrote empty embeddings.")
		return

	can_resume = (
		not args.retry
		and existing_meta is not None
		and bin_path.is_file()
		and existing_meta.get("version") == 1
		and existing_meta.get("sourceFile") == csv_path.name
		and existing_meta.get("sourceSha256") == source_sha256
		and existing_meta.get("model") == args.model
		and existing_meta.get("dimensions") == dims
		and existing_meta.get("dtype") == "float32"
		and existing_meta.get("textFormat") == TEXT_FORMAT
	)

	if can_resume and existing_meta is not None:
		bin_rows = bin_path.stat().st_size // row_bytes
		recorded_rows = int(existing_meta.get("embeddedRows", 0))
		start_row = max(0, min(bin_rows, recorded_rows, total_rows))
		file_mode = "r+b"
		print(f"[{csv_path.name}] Resuming from row {start_row}/{total_rows}...")
	else:
		if not args.retry and (existing_meta is not None or bin_path.exists()):
			reason = describe_restart_reason(
				existing_meta,
				bin_path,
				source_sha256=source_sha256,
				model_name=args.model,
				dimensions=dims,
			)
			print(f"[{csv_path.name}] Restarting from row 0/{total_rows} ({reason}).")
		else:
			action = "Retrying" if args.retry else "Embedding"
			print(f"[{csv_path.name}] {action} {total_rows} rows from scratch...")
		start_row = 0
		file_mode = "wb"

	embedded_rows = start_row
	current_budget = args.token_budget
	started_at = time.perf_counter()

	with bin_path.open(file_mode) as bin_file:
		if file_mode == "r+b":
			bin_file.truncate(start_row * row_bytes)
			bin_file.seek(0, os.SEEK_END)
		write_meta_atomic(
			meta_path,
			make_meta(
				source_file=csv_path.name,
				source_sha256=source_sha256,
				model_name=args.model,
				dimensions=dims,
				total_rows=total_rows,
				embedded_rows=embedded_rows,
				complete=embedded_rows == total_rows,
			),
		)

		try:
			for offset in range(start_row, total_rows, args.checkpoint_size):
				chunk = texts[offset : offset + args.checkpoint_size]
				chunk_vecs, current_budget = embedder.embed_chunk(
					chunk,
					max_batch_size=args.max_batch_size,
					token_budget=current_budget,
				)
				bin_file.write(chunk_vecs.tobytes())
				bin_file.flush()
				os.fsync(bin_file.fileno())

				embedded_rows = offset + len(chunk)
				write_meta_atomic(
					meta_path,
					make_meta(
						source_file=csv_path.name,
						source_sha256=source_sha256,
						model_name=args.model,
						dimensions=dims,
						total_rows=total_rows,
						embedded_rows=embedded_rows,
						complete=embedded_rows == total_rows,
					),
				)

				elapsed = max(time.perf_counter() - started_at, 1e-6)
				done_this_run = embedded_rows - start_row
				rate = done_this_run / elapsed
				remaining = total_rows - embedded_rows
				eta = remaining / rate if rate > 0 else 0.0
				pct = (embedded_rows / total_rows) * 100.0
				print(
					f"[{csv_path.name}] {embedded_rows}/{total_rows} ({pct:.1f}%) "
					f"| {rate:.0f} rows/s | ETA {eta:.1f}s"
				)
		except KeyboardInterrupt:
			bin_file.flush()
			os.fsync(bin_file.fileno())
			print(
				f"\nInterrupted! Progress for '{csv_path.name}' saved at {embedded_rows}/{total_rows} rows. "
				"Run again without --retry to resume.",
				file=sys.stderr,
			)
			raise

	total_elapsed = time.perf_counter() - started_at
	print(
		f"[{csv_path.name}] Done -> {bin_path.name} ({bin_path.stat().st_size:,} bytes) "
		f"in {total_elapsed:.2f}s."
	)


def main() -> int:
	load_dotenv()
	args = parse_args()
	dictionaries = discover_dictionaries(args.dictionaries_dir, args.dictionary)
	if not dictionaries:
		print(f"No dictionary CSV files found in {args.dictionaries_dir}.")
		return 0

	embedder_holder: list[Embedder | None] = [None]
	try:
		for csv_path in dictionaries:
			process_dictionary(csv_path, args=args, embedder_holder=embedder_holder)
	except KeyboardInterrupt:
		return 130
	return 0


if __name__ == "__main__":
	raise SystemExit(main())
