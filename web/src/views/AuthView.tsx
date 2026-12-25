import { useRef, useState, type ReactNode } from 'react';
import { useAuthStore } from '@/services/authStore';
import { authService } from '@/services/authService';
import { useTranslation } from '@/i18n';
import { AppBrandIcon } from '@/components/AppBrandIcon';
import { IosSegmentedControl } from '@/components/IosSegmentedControl';
import { IconCheck, IconEye, IconEyeOff } from '@/components/Icons';

export function AuthView({ storageNotices }: { storageNotices?: ReactNode }) {
  const { t } = useTranslation();
  const syncing = useAuthStore((s) => s.syncing);
  const [tab, setTab] = useState<'signin' | 'signup'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const confirmationRef = useRef<HTMLInputElement>(null);
  const firebaseReady = authService.isAvailable();
  const passwordTooShort = tab === 'signup' && password.length > 0 && password.length < 8;
  const passwordMismatch = tab === 'signup' && confirmPassword.length > 0 && password !== confirmPassword;

  // UX-6: mark the field the rejection actually concerns. The single `role="alert"` announces the
  // message once; without `aria-invalid` a screen-reader user who tabs back to the field later has
  // no indication it was the one rejected. "invalid email or password" marks both, because either
  // could be wrong and guessing would be worse.
  const emailInvalid =
    error === t('authErrorEmailRequired') ||
    error === t('authErrorEmailInUse') ||
    error === t('authErrorInvalid');
  const passwordInvalid =
    passwordTooShort ||
    passwordMismatch ||
    error === t('authErrorWeakPassword') ||
    error === t('authErrorPasswordMismatch') ||
    error === t('authErrorInvalid');

  const switchTab = (next: 'signin' | 'signup') => {
    if (busy) return;
    setTab(next);
    setError(null);
    setInfo(null);
    setConfirmPassword('');
  };

  const handleSubmit = async () => {
    setError(null);
    setInfo(null);
    if (!email.trim()) {
      setError(t('authErrorEmailRequired'));
      emailRef.current?.focus();
      return;
    }
    if (tab === 'signup' && password.length < 8) {
      setError(t('authErrorWeakPassword'));
      passwordRef.current?.focus();
      return;
    }
    if (tab === 'signup' && password !== confirmPassword) {
      setError(t('authErrorPasswordMismatch'));
      confirmationRef.current?.focus();
      return;
    }
    setBusy(true);
    try {
      if (tab === 'signin') {
        await authService.signInWithEmail(email, password, rememberMe);
      } else {
        await authService.signUpWithEmail(email, password, rememberMe);
        setInfo(t('authVerifyEmailSent'));
      }
    } catch (e) {
      const err = e as { code?: string; message?: string };
      const code = err.code
        ?? (typeof err.message === 'string' && err.message.includes('app-check')
          ? 'app-check'
          : 'auth_error');
      setError(mapAuthError(code, t));
    } finally {
      setBusy(false);
    }
  };

  const handleForgotPassword = async () => {
    setError(null);
    setInfo(null);
    if (!email.trim()) {
      setError(t('authErrorEmailRequired'));
      emailRef.current?.focus();
      return;
    }
    if (!emailRef.current?.reportValidity()) return;
    setBusy(true);
    try {
      await authService.sendPasswordResetEmail(email);
      setInfo(t('authResetEmailSent'));
    } catch (e) {
      const err = e as { code?: string; message?: string };
      const code = err.code
        ?? (typeof err.message === 'string' && err.message.includes('app-check')
          ? 'app-check'
          : 'auth_error');
      setError(mapAuthError(code, t));
    } finally {
      setBusy(false);
    }
  };

  const submitDisabled =
    !firebaseReady ||
    busy ||
    !email ||
    !password ||
    passwordTooShort ||
    (tab === 'signup' && !confirmPassword);

  return (
    <main className="app-shell auth-page">
      <div className="auth-page__card">
        <div className="auth-page__brand mb-6">
          <AppBrandIcon size={60} className="auth-page__app-icon mb-4" />
          <h1 className="auth-page__logo-text text-3xl font-extrabold tracking-tight text-on-background">
            {t('appName').toLowerCase()}
          </h1>
          <p className="auth-page__tagline text-xs font-semibold">{t('authTagline')}</p>
        </div>

        {storageNotices}

        {!firebaseReady ? (
          <div className="auth-page__alert" role="alert">{t('authFirebaseNotConfigured')}</div>
        ) : null}

        <IosSegmentedControl
          className="auth-page__tabs"
          aria-label={`${t('authSignIn')} / ${t('authSignUp')}`}
          options={[
            { value: 'signin' as const, label: t('authSignIn') },
            { value: 'signup' as const, label: t('authSignUp') },
          ]}
          value={tab}
          onChange={switchTab}
        />

        <form onSubmit={(e) => { e.preventDefault(); void handleSubmit(); }} className="auth-page__form">
          <div className="field">
            <label htmlFor="auth-email" className="field__label">{t('authEmail')}</label>
            <input
              id="auth-email"
              ref={emailRef}
              className="field__input"
              type="email"
              autoComplete="email"
              placeholder={t('authEmailPlaceholder')}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={!firebaseReady || busy}
              aria-invalid={emailInvalid || undefined}
              aria-describedby={emailInvalid && error ? 'auth-form-error' : undefined}
            />
          </div>
          <div className="field">
            <label htmlFor="auth-password" className="field__label">{t('authPassword')}</label>
            <div className="auth-page__password">
              <input
                id="auth-password"
                ref={passwordRef}
                className="field__input auth-page__password-input"
                type={showPassword ? 'text' : 'password'}
                autoComplete={tab === 'signup' ? 'new-password' : 'current-password'}
                placeholder="••••••••"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={!firebaseReady || busy}
                aria-describedby={
                  [
                    passwordTooShort ? 'auth-password-hint' : null,
                    passwordInvalid && error ? 'auth-form-error' : null,
                  ].filter(Boolean).join(' ') || undefined
                }
                aria-invalid={passwordInvalid || undefined}
              />
              <button
                type="button"
                className="auth-page__password-toggle"
                onClick={() => setShowPassword((v) => !v)}
                disabled={!firebaseReady || busy}
                aria-label={showPassword ? t('authHidePassword') : t('authShowPassword')}
                aria-pressed={showPassword}
                tabIndex={0}
              >
                {showPassword ? <IconEyeOff width={18} height={18} aria-hidden /> : <IconEye width={18} height={18} aria-hidden />}
              </button>
            </div>
            {passwordTooShort ? (
              <p id="auth-password-hint" className="auth-page__field-hint auth-page__field-hint--error" role="status">
                {t('authErrorWeakPassword')}
              </p>
            ) : null}
          </div>

          {tab === 'signup' ? (
            <div className="field">
              <label htmlFor="auth-confirm-password" className="field__label">{t('authConfirmPassword')}</label>
              <input
                id="auth-confirm-password"
                ref={confirmationRef}
                className="field__input"
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                placeholder="••••••••"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                disabled={!firebaseReady || busy}
                aria-invalid={passwordMismatch || undefined}
                aria-describedby={passwordMismatch ? 'auth-confirm-hint' : undefined}
              />
              {passwordMismatch ? (
                <p id="auth-confirm-hint" className="auth-page__field-hint auth-page__field-hint--error" role="status">
                  {t('authErrorPasswordMismatch')}
                </p>
              ) : null}
            </div>
          ) : null}

          <label
            htmlFor="auth-remember-me"
            className={`auth-page__remember ${rememberMe ? 'auth-page__remember--checked' : ''} ${!firebaseReady || busy ? 'auth-page__remember--disabled' : ''}`}
          >
            <input
              type="checkbox"
              id="auth-remember-me"
              className="sr-only"
              checked={rememberMe}
              onChange={(e) => setRememberMe(e.target.checked)}
              disabled={!firebaseReady || busy}
            />
            <span className="auth-page__custom-checkbox" aria-hidden="true">
              <IconCheck className="auth-page__custom-checkbox-icon" width={13} height={13} strokeWidth={3} />
            </span>
            <span className="auth-page__remember-text">
              <span className="auth-page__remember-title">{t('authRememberMe')}</span>
              <span className="auth-page__remember-sub">{t('authRememberMeSub')}</span>
            </span>
          </label>

          {error ? <p id="auth-form-error" className="auth-page__error" role="alert">{error}</p> : null}
          {info ? <p className="auth-page__info" role="status" aria-live="polite">{info}</p> : null}
          {syncing ? <p className="auth-page__sync" role="status" aria-live="polite">{t('syncInProgress')}</p> : null}

          <button
            type="submit"
            className="btn btn-primary auth-page__submit w-full"
            disabled={submitDisabled}
          >
            <span key={busy ? 'busy' : tab} className="auth-page__submit-label">
              {busy ? (
                <span className="add-txn__saving">
                  <span className="add-txn__spinner" aria-hidden />
                  <span>{t('loading')}</span>
                </span>
              ) : tab === 'signin' ? t('authSignIn') : t('authSignUp')}
            </span>
          </button>

          {tab === 'signin' ? (
            <button
              type="button"
              className="auth-page__forgot"
              onClick={() => void handleForgotPassword()}
              disabled={!firebaseReady || busy}
            >
              {t('authForgotPassword')}
            </button>
          ) : null}
        </form>

        <p className="auth-page__hint text-center text-xs">{t('authOfflineHint')}</p>
      </div>
    </main>
  );
}

function mapAuthError(code: string, t: (key: import('@/i18n').TranslationKey) => string): string {
  if (code.startsWith('auth/invalid-credential') || code.startsWith('auth/wrong-password')) return t('authErrorInvalid');
  if (code.startsWith('auth/user-not-found')) return t('authErrorInvalid');
  if (code.startsWith('auth/invalid-email')) return t('authErrorInvalid');
  if (code.startsWith('auth/email-already-in-use')) return t('authErrorEmailInUse');
  if (code.startsWith('auth/weak-password')) return t('authErrorWeakPassword');
  if (code.startsWith('auth/unauthorized-domain')) return t('authErrorUnauthorizedDomain');
  if (code.startsWith('auth/too-many-requests')) return t('authErrorTooManyAttempts');
  if (code.startsWith('auth/network-request-failed')) return t('authErrorNetwork');
  if (code.includes('app-check') || code.includes('appCheck')) return t('authErrorAppCheck');
  if (code === 'firebase_not_configured') return t('authFirebaseNotConfigured');
  return t('authErrorGeneric');
}
