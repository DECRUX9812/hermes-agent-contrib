"""Hardening contracts added for the gateway shadow lane."""

import time

import pytest

from botsvc.service import BotService


@pytest.fixture
def svc(tmp_path):
    service = BotService(tmp_path / 'bots.db')
    try:
        yield service
    finally:
        service.close()


def test_memory_scope_validator_rejects_an_ownerless_scope(tmp_path):
    service = BotService(tmp_path / 'bots.db', scope_validator=lambda scope: scope == 'profile:real')
    try:
        with pytest.raises(ValueError, match='real owner'):
            service.register('scout', memory_scope='profile:invented')
        bot = service.register('scout', memory_scope='profile:real')
        assert bot['memory_scope'] == 'profile:real'
    finally:
        service.close()


def test_profile_generation_is_part_of_bot_identity(svc):
    first = svc.register('scout', bot_id='bot-gen-1', memory_scope='scope-1', profile_generation='gen-1')
    second = svc.register('scout', bot_id='bot-gen-2', memory_scope='scope-2', profile_generation='gen-2')
    svc.send(first['id'], 'generation-one work', idempotency_key='same-delivery')

    assert svc.claim(second['id']) is None
    assert svc.claim(first['id'])['body'] == 'generation-one work'


def test_heartbeat_extends_a_live_claim_and_expired_claim_is_reclaimed(svc):
    bot = svc.register('scout')['id']
    svc.send(bot, 'work')
    claimed = svc.claim(bot, lease_seconds=0.08)

    time.sleep(0.03)
    assert svc.heartbeat(bot, claimed['id'], lease_seconds=0.08) is True
    time.sleep(0.04)
    assert svc.sweep() == 0  # heartbeat renewed it; not yet expired
    time.sleep(0.05)
    assert svc.sweep() == 1
    assert svc.claim(bot)['attempts'] == 2
