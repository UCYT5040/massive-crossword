#!/usr/bin/env python3
"""Interactive script to sync or copy files to/from Google Drive using rclone."""

import shutil
import subprocess
import sys
from pathlib import Path

PRESET_TARGETS = {
    "1": ("dictionaries", "dictionaries", "Dictionaries & embeddings (1.7GB+ binary vectors and CSVs)"),
    "2": ("raw_dictionaries", "raw_dictionaries", "Raw dictionary dumps"),
    "3": ("static/chunks", "static/chunks", "Generated crossword chunks"),
    "4": ("all", None, "All related directories above"),
    "5": ("custom", None, "Custom local / remote directory path"),
}


def check_rclone() -> None:
    if not shutil.which("rclone"):
        print("\033[91mError: 'rclone' is not installed or not in PATH.\033[0m", file=sys.stderr)
        print("Please install rclone first: https://rclone.org/install/", file=sys.stderr)
        sys.exit(1)


def get_default_remote() -> str:
    try:
        res = subprocess.run(["rclone", "listremotes"], capture_output=True, text=True, check=True)
        remotes = [line.strip() for line in res.stdout.splitlines() if line.strip()]
        if remotes:
            # Prefer 'Drive:' or 'gdrive:' if present
            for r in remotes:
                if "drive" in r.lower():
                    return r.rstrip(":")
            return remotes[0].rstrip(":")
    except Exception:
        pass
    return "Drive"


def prompt(text: str, default: str) -> str:
    prompt_str = f"{text} [{default}]: " if default else f"{text}: "
    val = input(prompt_str).strip()
    return val if val else default


def main() -> None:
    check_rclone()

    print("\n\033[1m=== Google Drive Sync (via rclone) ===\033[0m\n")

    # 1. Direction
    print("Select direction:")
    print("  1) Local -> Google Drive (Upload)")
    print("  2) Google Drive -> Local (Download)")
    dir_choice = prompt("Choose direction (1 or 2)", "1")
    direction = "upload" if dir_choice == "1" else "download"

    # 2. Remote Name & Base Path
    default_remote = get_default_remote()
    remote_name = prompt("\nrclone remote name", default_remote).rstrip(":")
    default_base_path = f"{remote_name}:massive-crossword"
    remote_base = prompt("Remote base path", default_base_path)

    # 3. Target directory selection
    print("\nSelect target(s) to sync:")
    for key, (name, _, desc) in PRESET_TARGETS.items():
        print(f"  {key}) {name:16} - {desc}")
    target_choice = prompt("Choose target (1-5)", "1")

    pairs_to_sync: list[tuple[Path, str]] = []

    if target_choice in ("1", "2", "3"):
        local_rel, remote_sub, _ = PRESET_TARGETS[target_choice]
        pairs_to_sync.append((Path(local_rel), f"{remote_base}/{remote_sub}"))
    elif target_choice == "4":
        for k in ("1", "2", "3"):
            local_rel, remote_sub, _ = PRESET_TARGETS[k]
            pairs_to_sync.append((Path(local_rel), f"{remote_base}/{remote_sub}"))
    else:
        custom_local = prompt("Custom local path", "dictionaries")
        custom_remote = prompt("Custom remote path", f"{remote_base}/{Path(custom_local).name}")
        pairs_to_sync.append((Path(custom_local), custom_remote))

    # 4. Command type: copy vs sync
    print("\nAction type:")
    print("  1) copy (safely copy new/modified files, will NOT delete remote/local files)")
    print("  2) sync (make destination exactly match source, will DELETE files missing in source)")
    action_choice = prompt("Choose action (1 or 2)", "1")
    action = "copy" if action_choice == "1" else "sync"

    # 5. Dry run
    dry_run_choice = prompt("\nDry run only? (y/n)", "n").lower()
    is_dry_run = dry_run_choice in ("y", "yes")

    # Summary
    print("\n\033[1m--- Summary of Operations ---\033[0m")
    print(f"Action:    rclone {action}" + (" (DRY RUN)" if is_dry_run else ""))
    print(f"Direction: {direction.upper()}")
    for local_path, remote_path in pairs_to_sync:
        if direction == "upload":
            print(f"  {local_path} -> {remote_path}")
        else:
            print(f"  {remote_path} -> {local_path}")

    confirm = prompt("\nProceed? (Y/n)", "y").lower()
    if confirm not in ("y", "yes"):
        print("Aborted.")
        sys.exit(0)

    # Execute
    print("\nRunning transfer...")
    for local_path, remote_path in pairs_to_sync:
        if direction == "upload":
            src = str(local_path)
            dest = remote_path
        else:
            src = remote_path
            dest = str(local_path)
            local_path.mkdir(parents=True, exist_ok=True)

        cmd = ["rclone", action, src, dest, "-P", "--stats-one-line"]
        if is_dry_run:
            cmd.append("--dry-run")

        print(f"\n\033[36m> {' '.join(cmd)}\033[0m")
        try:
            subprocess.run(cmd, check=True)
        except subprocess.CalledProcessError as e:
            print(f"\033[91mError executing rclone: exit code {e.returncode}\033[0m", file=sys.stderr)
            sys.exit(e.returncode)

    print("\n\033[92mTransfer completed successfully!\033[0m\n")


if __name__ == "__main__":
    main()
