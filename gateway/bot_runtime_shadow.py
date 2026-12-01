"""Flagged shadow writes for the bot runtime.

The production delivery path remains authoritative. When ``bot_runtime.shadow`` is on, each
canonical Bot Chat delivery projection is also represented in ``botsvc`` so the two lanes can be
compared without changing user-visible behaviour.
"""

from __future__ import annotations

import hashlib
import logging
from pathlib import Path

from botsvc.service import BotService

logger = logging.getLogger(__name__)
_SERVICES: dict[tuple[str, str], BotService] = {}
LEASE_SECONDS = 30.0


def shadow_enabled(home: str | Path | None = None) -> bool:
    """The install-level shadow flag, read as user YAML rather than through defaults.

    The runtime database is install-level too. Reading the served or sending profile's own
    config would let one multiplexed profile silently switch another profile's comparison lane.
    """
    try:
        from hermes_cli.config_effective import load_user_config_effective
        config_path = None
        if home is not None:
            config_path = _install_root(Path(home)) / 'config.yaml'
        cfg = load_user_config_effective(config_path) or {}
        return bool((cfg.get('bot_runtime') or {}).get('shadow'))
    except Exception:
        logger.debug('bot_runtime.shadow config read failed', exc_info=True)
        return False


def _install_root(home: Path) -> Path:
    from tools.bot_mode_probe import _hermes_root
    return _hermes_root(home)


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode('utf-8')).hexdigest()


def _service(root: Path, home: Path) -> BotService:
    resolved = str(home.resolve())
    scope_prefix = 'profile:' + _digest(resolved) + ':generation:'

    def validates_scope(scope: str) -> bool:
        # The runtime may name the owning profile generation's memory boundary; it may not mint a parallel one.
        return scope.startswith(scope_prefix) and home.is_dir()

    key = (str(root.resolve()), resolved)
    service = _SERVICES.get(key)
    if service is None:
        service = BotService(root / 'bot-runtime-shadow.db', scope_validator=validates_scope)
        _SERVICES[key] = service
    return service


def _generation(home: Path) -> str:
    """The profile's persisted incarnation; `default` is the undeletable default profile."""
    from hermes_cli.profile_incarnation import ensure_profile_incarnation
    return ensure_profile_incarnation(home) or 'default'


def generation_current(home: str | Path, generation: str) -> bool:
    """True when ``generation`` is still the profile home's live incarnation."""
    return _generation(Path(home)) == generation


def record_shadow_delivery(home: str | Path, profile_name: str, delivery_id: str,
                           message: str, old_result: dict, *, expected_generation: str | None = None) -> dict | None:
    """Record one delivery through the runtime and emit the comparison line.

    Every exception is contained here: the shadow is evidence gathering, never a delivery dependency.
    """
    try:
        home_path = Path(home)
        if not home_path.is_dir():
            raise ValueError(f'profile home does not exist: {home_path}')
        root = _install_root(home_path)
        generation = _generation(home_path)
        if expected_generation is not None and expected_generation != generation:
            runtime_state = 'refused:stale_generation'
            old_state = str(old_result.get('status') or 'unknown')
            logger.info(
                'bot_runtime_shadow comparison delivery_id=%s bot=%s generation=%s '
                'old_path_result=%s runtime_result=%s agreement=no',
                delivery_id, profile_name, generation, old_state, runtime_state)
            return {'delivery_id': delivery_id, 'old_path_result': old_state,
                    'runtime_result': runtime_state, 'agreement': False,
                    'profile_generation': generation}
        service = _service(root, home_path)
        resolved = str(home_path.resolve())
        memory_scope = 'profile:' + _digest(resolved) + ':generation:' + generation
        bot_id = 'bot_' + _digest(f'{resolved}\0{generation}\0{profile_name}')[:32]
        bot = service.ensure(bot_id, profile_name, memory_scope=memory_scope,
                             profile_generation=generation)
        receipt = service.send(bot['id'], message, sender='gateway-shadow', idempotency_key=delivery_id)
        old_state = str(old_result.get('status') or 'unknown')
        if receipt['state'] in {'done', 'failed', 'dead'}:
            # A send-side and an admission-side observation of the same delivery can both reach
            # the shadow. The idempotency key makes the second one a reread, never a busy turn.
            runtime_state = receipt['state']
        else:
            claimed = service.claim(bot['id'], lease_seconds=LEASE_SECONDS)
            if claimed is None:
                runtime_state = 'busy'
            else:
                service.heartbeat(bot['id'], claimed['id'], lease_seconds=LEASE_SECONDS)
                receipt = service.finish(bot['id'], claimed['id'], reply='shadow-claim-acknowledged')
                runtime_state = receipt['state']
        # The comparison is deliberately narrow: both lanes agree when the old lane has accepted
        # work (queued/claimed) or completed it (settled). A failed/stalled old lane disagrees
        # because the runtime could still claim the same delivery independently.
        agreement = runtime_state == 'done' and old_state in {'queued', 'claimed', 'settled'}
        logger.info(
            'bot_runtime_shadow comparison delivery_id=%s bot=%s generation=%s '
            'old_path_result=%s runtime_result=%s agreement=%s',
            delivery_id, profile_name, generation, old_state, runtime_state,
            'yes' if agreement else 'no')
        return {'delivery_id': delivery_id, 'old_path_result': old_state,
                'runtime_result': runtime_state, 'agreement': agreement,
                'profile_generation': generation}
    except Exception as exc:
        logger.warning('bot_runtime_shadow delivery %s failed; old path unaffected: %s',
                       delivery_id, exc, exc_info=True)
        return None


def record_if_enabled(home: str | Path, profile_name: str, delivery_id: str,
                      message: str, old_result: dict) -> dict | None:
    if not shadow_enabled(home):
        return None
    return record_shadow_delivery(home, profile_name, delivery_id, message, old_result)


def close_services() -> None:
    for service in _SERVICES.values():
        service.close()
    _SERVICES.clear()
