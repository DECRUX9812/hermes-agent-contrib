"""BotService: the four invariants, tested as behaviour rather than as promises.

Every test here corresponds to a way bot mode currently fails in the gateway:
two turns racing one bot, a message delivered twice on retry, a crashed worker wedging a
bot until restart, and memory addressed by a string that two bots can collide on.
"""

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


def _bot(svc, name='scout'):
    return svc.register(name, soul='terse', model='local/lfm3')['id']


def test_send_queues_and_reports_a_receipt(svc):
    bot = _bot(svc)
    receipt = svc.send(bot, 'check the build')

    assert receipt['state'] == 'queued'
    assert receipt['attempts'] == 0
    assert svc.status(bot)['state'] == 'idle'
    assert svc.status(bot)['inbox'] == {'queued': 1}


def test_single_writer_one_turn_per_bot(svc):
    """The turn table's primary key is the guarantee: a second claim cannot exist."""
    bot = _bot(svc)
    svc.send(bot, 'first')

    claimed = svc.claim(bot)
    assert claimed is not None
    assert svc.claim(bot) is None          # busy: not an error, just no slot
    assert svc.status(bot)['state'] == 'thinking'


def test_messages_queue_behind_the_running_turn(svc):
    """A message to a busy bot waits its turn; it never joins the live one."""
    bot = _bot(svc)
    svc.send(bot, 'first')
    running = svc.claim(bot)
    svc.send(bot, 'second')

    assert svc.claim(bot) is None
    svc.finish(bot, running['id'], reply='done')

    nxt = svc.claim(bot)
    assert nxt['body'] == 'second'
    assert nxt['state'] == 'claimed'


def test_inbox_is_fifo(svc):
    bot = _bot(svc)
    for body in ('alpha', 'beta', 'gamma'):
        svc.send(bot, body)

    seen = []
    for _ in range(3):
        claimed = svc.claim(bot)
        seen.append(claimed['body'])
        svc.finish(bot, claimed['id'], reply='ok')

    assert seen == ['alpha', 'beta', 'gamma']


def test_idempotent_send_lands_once(svc):
    """A retry after a crash mid-send must not deliver twice."""
    bot = _bot(svc)
    first = svc.send(bot, 'deploy', idempotency_key='k1')
    second = svc.send(bot, 'deploy', idempotency_key='k1')

    assert first['id'] == second['id']
    assert len(svc.inbox(bot)) == 1


def test_expired_lease_is_reclaimed_without_a_restart(svc):
    """A worker that died holding the slot costs one lease, not the bot."""
    bot = _bot(svc)
    svc.send(bot, 'work')
    claimed = svc.claim(bot, lease_seconds=0.01)
    assert claimed is not None
    time.sleep(0.05)          # let the lease lapse, as a dead worker would

    assert svc.sweep() == 1
    again = svc.claim(bot)
    assert again is not None
    assert again['attempts'] == 2


def test_poison_message_dead_letters(svc):
    bot = _bot(svc)
    svc.send(bot, 'explode')

    for _ in range(3):
        claimed = svc.claim(bot)
        svc.finish(bot, claimed['id'], error='tool crashed')

    assert svc.message(claimed['id'])['state'] == 'dead'
    assert svc.status(bot)['inbox'].get('dead') == 1
    assert svc.claim(bot) is None


def test_memory_scope_is_typed_and_isolated(svc):
    """Two bots may share a display name never, and a scope never; scope comes from the id."""
    a = svc.register('scout')
    b = svc.register('scout2')

    assert a['memory_scope'] != b['memory_scope']
    assert a['memory_scope'] == f"bot.{a['id']}"
    with pytest.raises(Exception):
        svc.register('scout')          # names are unique: no two bots answer to one handle


def test_two_bots_do_not_block_each_other(svc):
    a, b = _bot(svc, 'scout'), _bot(svc, 'archivist')
    svc.send(a, 'for a')
    svc.send(b, 'for b')

    assert svc.claim(a)['body'] == 'for a'
    assert svc.claim(b)['body'] == 'for b'
    assert svc.claim(a) is None
