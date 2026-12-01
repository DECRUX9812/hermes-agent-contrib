import logging

from gateway import bot_runtime_shadow


def _home(tmp_path, name='ops'):
    home = tmp_path / 'root' / 'profiles' / name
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
    assert (tmp_path / 'root' / 'bot-runtime-shadow.db').exists()
    bot_runtime_shadow.close_services()


def test_shadow_error_is_contained_and_logged(tmp_path, caplog, monkeypatch):
    home = _home(tmp_path)
    monkeypatch.setattr(bot_runtime_shadow, '_generation', lambda home: (_ for _ in ()).throw(RuntimeError('boom')))
    caplog.set_level(logging.WARNING, logger='gateway.bot_runtime_shadow')
    assert bot_runtime_shadow.record_shadow_delivery(home, 'ops', 'c' * 32, 'hello', {'status': 'queued'}) is None
    assert 'old path unaffected' in caplog.text


def test_kill_switch_off_records_nothing(monkeypatch, tmp_path):
    monkeypatch.setattr(bot_runtime_shadow, 'shadow_enabled', lambda: False)
    assert bot_runtime_shadow.record_if_enabled(_home(tmp_path), 'ops', 'd' * 32, 'hello', {'status': 'queued'}) is None
    assert not (tmp_path / 'root' / 'bot-runtime-shadow.db').exists()
