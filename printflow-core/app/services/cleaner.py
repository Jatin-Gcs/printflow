import os
import shutil
import time
import uuid
import logging
from pathlib import Path
from typing import Callable, Optional, Iterable
from apscheduler.schedulers.background import BackgroundScheduler

logger = logging.getLogger("RetentionManager")
logging.basicConfig(level=logging.INFO)

class EphemeralStorageManager:
    """
    Automated retention manager enforcing a strict TTL policy.
    Deletes individual expired files inside ingress/normalized/spool and cleans up
    empty customer directories immediately on handover or TTL expiration.
    """

    def __init__(
        self,
        base_directory: Path,
        ttl_seconds: int = 900,
        on_session_purged: Optional[Callable[[str], None]] = None
    ):
        self.base_dir = Path(base_directory)
        self.ttl = ttl_seconds
        self.on_session_purged = on_session_purged
        self.scheduler = BackgroundScheduler()

    def start_retention_service(self) -> None:
        """Starts the background cron ticker (runs every 60 seconds)."""
        self.scheduler.add_job(
            self.execute_purge_sweep,
            "interval",
            seconds=60,
            id="ttl_purge_sweep",
            max_instances=1,
            coalesce=True
        )
        self.scheduler.start()
        logger.info(f"[CLEANER] Ephemeral TTL purge service active (base={self.base_dir}, TTL={self.ttl}s, Sweep=60s).")

    def purge_session_files(self, session_id: str, file_paths: Iterable[Optional[str]]) -> int:
        """
        Immediately deletes all source & normalized files for a completed/handed-over session
        and removes any resulting empty customer folders in ingress/normalized.
        """
        deleted_count = 0
        parent_dirs_to_check = set()

        for raw_path in file_paths:
            if not raw_path:
                continue
            try:
                p = Path(raw_path)
                if p.exists() and p.is_file():
                    parent_dirs_to_check.add(p.parent)
                    try:
                        p.chmod(0o777)
                    except Exception:
                        pass
                    p.unlink()
                    deleted_count += 1
            except Exception as ex:
                logger.warning(f"[CLEANER] Could not delete file {raw_path}: {ex}")

        # Remove normalized/<session_id> directory completely
        norm_session_dir = self.base_dir / "normalized" / session_id
        if norm_session_dir.exists() and norm_session_dir.is_dir():
            shutil.rmtree(norm_session_dir, ignore_errors=True)

        # Remove empty customer folder in ingress/<shop>_<phone> if no active files remain
        ingress_root = (self.base_dir / "ingress").resolve()
        for parent in parent_dirs_to_check:
            try:
                resolved_parent = parent.resolve()
                if resolved_parent != ingress_root and ingress_root in resolved_parent.parents:
                    if resolved_parent.exists() and not any(resolved_parent.iterdir()):
                        resolved_parent.rmdir()
                        logger.info(f"[CLEANER] Removed empty customer ingress folder: {resolved_parent.name}")
            except Exception:
                pass

        if deleted_count > 0:
            logger.info(f"[CLEANER] Handover/purge deleted {deleted_count} file(s) for session {session_id}.")
        return deleted_count

    def execute_purge_sweep(self) -> None:
        """Executes a complete sweep across storage tiers for files/folders older than TTL."""
        current_time = time.time()
        quarantine_dir = self.base_dir / "quarantine"
        quarantine_dir.mkdir(parents=True, exist_ok=True)

        # 1. File-level sweep inside ingress/ so repeat customers don't keep old files alive indefinitely
        ingress_dir = self.base_dir / "ingress"
        if ingress_dir.exists():
            for customer_dir in list(ingress_dir.iterdir()):
                if not customer_dir.is_dir():
                    continue
                for file_path in list(customer_dir.iterdir()):
                    if file_path.is_file():
                        try:
                            if current_time - file_path.stat().st_mtime > self.ttl:
                                file_path.chmod(0o777)
                                file_path.unlink()
                        except Exception as ex:
                            logger.warning(f"[CLEANER] Ingress file unlink deferred ({file_path.name}): {ex}")
                # Remove customer folder if empty
                try:
                    if not any(customer_dir.iterdir()):
                        customer_dir.rmdir()
                except Exception:
                    pass

        # 2. Directory-level atomic quarantine sweep for normalized/ and spool/
        target_roots = [
            self.base_dir / "normalized",
            self.base_dir / "spool"
        ]

        for root in target_roots:
            if not root.exists():
                continue

            for session_dir in list(root.iterdir()):
                if not session_dir.is_dir() or session_dir.name.startswith("quarantine_"):
                    continue

                try:
                    dir_stat = session_dir.stat()
                    if current_time - dir_stat.st_mtime > self.ttl:
                        session_id = session_dir.name
                        quarantine_name = f"quarantine_{session_id}_{uuid.uuid4().hex[:6]}"
                        quarantine_path = quarantine_dir / quarantine_name

                        session_dir.rename(quarantine_path)
                        logger.info(f"[CLEANER] Session {session_id} expired. Moved to quarantine: {quarantine_name}")

                        self._safe_unlink_quarantine(quarantine_path)

                        if self.on_session_purged:
                            self.on_session_purged(session_id)

                except PermissionError:
                    logger.warning(f"[CLEANER] Directory {session_dir.name} in active use. Deferring to next sweep.")
                except Exception as ex:
                    logger.error(f"[CLEANER] Sweep error on {session_dir.name}: {ex}")

        # 3. Retry any deferred quarantine folders
        if quarantine_dir.exists():
            for q_dir in list(quarantine_dir.iterdir()):
                if q_dir.is_dir():
                    self._safe_unlink_quarantine(q_dir)

    def _safe_unlink_quarantine(self, quarantine_path: Path) -> None:
        """Recursively removes quarantined files, gracefully surviving transient locks."""
        all_cleared = True

        for root, dirs, files in os.walk(quarantine_path, topdown=False):
            for file_name in files:
                file_path = Path(root) / file_name
                try:
                    file_path.chmod(0o777)
                    file_path.unlink()
                except PermissionError:
                    all_cleared = False
                except Exception as ex:
                    logger.error(f"[CLEANER] Could not unlink {file_path}: {ex}")
                    all_cleared = False

            for dir_name in dirs:
                subdir_path = Path(root) / dir_name
                try:
                    subdir_path.rmdir()
                except OSError:
                    all_cleared = False

        if all_cleared:
            try:
                quarantine_path.rmdir()
                logger.info(f"[CLEANER] Purged quarantine container: {quarantine_path.name}")
            except OSError:
                pass