import { useState, type FormEvent } from 'react';
import { api, isHomeMounted } from '../lib/api';
import { useI18n } from '../lib/i18n';

export function Login({ onDone }: { onDone: () => void }) {
  const { t } = useI18n();
  const [token, setToken] = useState('');
  const [error, setError] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api.login(token.trim());
      setToken('');
      onDone();
    } catch {
      setError(true);
    }
  };
  return (
    <div className="login">
      <form className="card" onSubmit={submit}>
        <img src="./icon.svg" alt="" width={48} height={48} />
        <h1>{t('login.title')}</h1>
        <p className="muted">{t('login.body')}</p>
        <label htmlFor="token">{t('login.token')}</label>
        <input id="token" type="password" autoComplete="current-password" value={token} onChange={(e) => setToken(e.target.value)} required />
        {error && <p className="error" role="alert">{t('login.error')}</p>}
        <button className="btn primary" type="submit">{t('login.submit')}</button>
        {isHomeMounted() && <a href="/">← {t('app.home')}</a>}
      </form>
    </div>
  );
}
