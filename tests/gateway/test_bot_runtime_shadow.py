import logging

from gateway import bot_runtime_shadow


def _home(tmp_path, name='ops'):
    home = tmp_path / '.hermes' / 'profiles' / name
    home.mkdir(parents=True)
    return home


def test_shadow_records_register_send_claim_finish_and_comparison(tmp_path, caplog):
    home = _home(tmp_path)
    caplog.set_level(logging.INFO, logger='gateway.bot_runtime_shadow')

    out = bot_runtime_shadow.record_shadow_delivery(
        home, 'ops', 'a' * 32, 'hello ops', {'status': 'queued'})

    assert out['runtime_result'] == 'done'
    assert out['old_path_result'] == 'queued'
    assert out['agreement'] is True
    assert 'old_path_result=queued runtime_result=done agreement=yes' in caplog.text
    bot_runtime_shadow.close_services()


def test_shadow_idempotency_key_lands_once(tmp_path):
    home = _home(tmp_path)
    first = bot_runtime_shadow.record_shadow_delivery(home, 'ops', 'b' * 32, 'hello', {'status': 'queued'})
    second = bot_runtime_shadow.record_shadow_delivery(home, 'ops', 'b' * 32, 'hello', {'status': 'queued'})
    assert first['profile_generation'] == second['profile_generation']
    assert (tmp_path / '.hermes' / 'bot-runtime-shadow.db').exists()
    bot_runtime_shadow.close_services()


def test_shadow_error_is_contained_and_logged(tmp_path, caplog, monkeypatch):
    home = _home(tmp_path)
    monkeypatch.setattr(bot_runtime_shadow, '_generation', lambda home: (_ for _ in ()).throw(RuntimeError('boom')))
    caplog.set_level(logging.WARNING, logger='gateway.bot_runtime_shadow')
    assert bot_runtime_shadow.record_shadow_delivery(home, 'ops', 'c' * 32, 'hello', {'status': 'queued'}) is None
    assert 'old path unaffected' in caplog.text


def test_kill_switch_off_records_nothing(monkeypatch, tmp_path):
    monkeypatch.setattr(bot_runtime_shadow, 'shadow_enabled', lambda *args: False)
    assert bot_runtime_shadow.record_if_enabled(_home(tmp_path), 'ops', 'd' * 32, 'hello', {'status': 'queued'}) is None
    assert not (tmp_path / '.hermes' / 'bot-runtime-shadow.db').exists()


def test_shadow_binds_real_profile_generation_and_refuses_stale_generation(tmp_path, caplog):
    from hermes_cli.profile_incarnation import write_fresh_profile_incarnation

    home = _home(tmp_path)
    caplog.set_level(logging.INFO, logger='gateway.bot_runtime_shadow')
    first = bot_runtime_shadow.record_shadow_delivery(
        home, 'ops', 'e' * 32, 'generation one', {'status': 'queued'})
    assert first['profile_generation'] != 'default'
    assert len(first['profile_generation']) == 32

    replacement_generation = write_fresh_profile_incarnation(home)
    stale = bot_runtime_shadow.record_shadow_delivery(
        home, 'ops', 'f' * 32, 'stale generation', {'status': 'queued'},
        expected_generation=first['profile_generation'])

    assert replacement_generation != first['profile_generation']
    assert stale['profile_generation'] == replacement_generation
    assert stale['runtime_result'] == 'refused:stale_generation'
    assert stale['agreement'] is False
    assert 'runtime_result=refused:stale_generation agreement=no' in caplog.text
    bot_runtime_shadow.close_services()


def test_desktop_closed_transport_stall_still_produces_a_runtime_claim(tmp_path, monkeypatch, caplog):
    """No live owner (the desktop/authority side closed) means the old lane cannot even admit;
    the send-side shadow still claims the same delivery and the comparison disagrees."""
    import sqlite3
    from tools import bot_live_delivery, bot_mode_dm

    home = _home(tmp_path)
    dm_dir = tmp_path / 'dm'
    dm_dir.mkdir()
    monkeypatch.setattr(bot_runtime_shadow, 'shadow_enabled', lambda *args: True)
    monkeypatch.setattr(bot_mode_dm, '_dm_dir', lambda: dm_dir)
    monkeypatch.setattr(bot_live_delivery, 'find_canonical_live_owner', lambda home: None)
    caplog.set_level(logging.INFO, logger='gateway.bot_runtime_shadow')

    raw = bot_mode_dm._start_delivery(['hermes', '-p', 'ops'], 'desktop closed proof', '@ops',
                                      stdin_file=False, task_id=None, agent=None, profile_home=home)
    assert 'runtime_unavailable' in raw and 'NOT sent' in raw

    db = sqlite3.connect(tmp_path / '.hermes' / 'bot-runtime-shadow.db')
    try:
        row = db.execute('SELECT body, state FROM messages').fetchone()
    finally:
        db.close()
        bot_runtime_shadow.close_services()
    assert row == ('desktop closed proof', 'done')
    assert 'old_path_result=runtime_unavailable runtime_result=done agreement=no' in caplog.text
    assert 'ungenerated' not in caplog.text
