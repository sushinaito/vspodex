'use client';

import { useActionState, useState } from 'react';
import { useI18n } from '@/components/i18n-provider';
import { Icon } from '@/components/console/icon';
import { updateProfileAction, type UpdateProfileResult } from '@/lib/actions/profile';
import { isAllowedAvatarChange, isAllowedAvatarUrl } from '@/lib/avatar-policy';

interface InitialProfile {
  username: string;
  displayName: string;
  avatarUrl: string | null;
  statusMessage: string | null;
  bio: string | null;
}

export function ProfileEditor({ initial }: { initial: InitialProfile }) {
  const { t } = useI18n();
  const [avatarPreview, setAvatarPreview] = useState(initial.avatarUrl ?? '');
  const [avatarOk, setAvatarOk] = useState(true);
  const [statusMessage, setStatusMessage] = useState(initial.statusMessage ?? '');
  const [bio, setBio] = useState(initial.bio ?? '');

  const [state, formAction, pending] = useActionState<UpdateProfileResult | null, FormData>(
    async (prev, fd) => {
      const value = String(fd.get('avatarUrl') ?? '').trim() || null;
      if (!isAllowedAvatarChange(value, initial.avatarUrl)) return { ok: false, errorKey: 'profile.error.avatarHost' };
      return updateProfileAction(prev, fd);
    },
    null,
  );

  const trimmedPreview = avatarPreview.trim();
  const invalidAvatar = !isAllowedAvatarChange(trimmedPreview || null, initial.avatarUrl);
  const showPreview = avatarOk && Boolean(trimmedPreview) && isAllowedAvatarUrl(trimmedPreview);

  return (
    <form action={formAction} className="ts-settings-form">
      <div className="ts-settings-profile">
        {showPreview ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={trimmedPreview}
            alt=""
            className="ts-settings-avatar"
            referrerPolicy="no-referrer"
            onError={() => setAvatarOk(false)}
            onLoad={() => setAvatarOk(true)}
          />
        ) : (
          <div className="ts-settings-avatar ts-settings-avatar--fallback" aria-hidden>
            {initial.displayName.charAt(0).toUpperCase()}
          </div>
        )}
        <div className="ts-settings-profile__meta">
          <p className="ts-settings-profile__name">@{initial.username}</p>
          <p className="ts-settings-profile__hint">{t('profile.avatarHelp')}</p>
        </div>
      </div>

      <Field
        label={t('profile.avatarUrl')}
        name="avatarUrl"
        defaultValue={initial.avatarUrl ?? ''}
        maxLength={2048}
        placeholder={t('profile.avatarPlaceholder')}
        onChange={(value) => {
          setAvatarPreview(value);
          setAvatarOk(true);
        }}
        type="url"
        invalid={invalidAvatar}
        help={invalidAvatar ? t('profile.error.avatarHost') : undefined}
      />

      <Field
        label={t('profile.displayName')}
        name="displayName"
        defaultValue={initial.displayName}
        maxLength={48}
        required
      />

      <Field
        label={t('profile.statusMessage')}
        name="statusMessage"
        defaultValue={statusMessage}
        onChange={setStatusMessage}
        maxLength={140}
        placeholder={t('profile.statusPlaceholder')}
        counter={`${statusMessage.length}/140`}
      />

      <Field
        label={t('profile.bio')}
        name="bio"
        defaultValue={bio}
        onChange={setBio}
        maxLength={500}
        placeholder={t('profile.bioPlaceholder')}
        multiline
        rows={4}
        counter={`${bio.length}/500`}
        help={t('profile.bioHelp')}
      />

      <div className="ts-settings-actions">
        <button type="submit" disabled={pending || invalidAvatar} className="ts-button-primary">
          <Icon name="check" size={14} />
          {pending ? t('profile.saving') : t('profile.save')}
        </button>
      </div>

      {state && (
        <div className={`ts-settings-notice ${state.ok ? 'is-success' : 'is-error'}`} role="status">
          {state.ok ? t('profile.saved') : t(state.errorKey)}
        </div>
      )}
    </form>
  );
}

interface FieldProps {
  label: string;
  name: string;
  defaultValue?: string;
  maxLength?: number;
  placeholder?: string;
  required?: boolean;
  multiline?: boolean;
  rows?: number;
  counter?: string;
  help?: string;
  type?: 'text' | 'url';
  onChange?: (value: string) => void;
  invalid?: boolean;
}

function Field({
  label,
  name,
  defaultValue,
  maxLength,
  placeholder,
  required,
  multiline,
  rows,
  counter,
  help,
  type = 'text',
  onChange,
  invalid,
}: FieldProps) {
  const handleChange = (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    onChange?.(event.currentTarget.value);
  };

  return (
    <div className="ts-settings-field">
      <div className="ts-settings-field__head">
        <label className="ts-settings-label" htmlFor={`settings-field-${name}`}>{label}</label>
        {counter && <span className="ts-settings-field__counter" aria-hidden>{counter}</span>}
      </div>
      {multiline ? (
        <textarea
          id={`settings-field-${name}`}
          name={name}
          defaultValue={defaultValue}
          maxLength={maxLength}
          placeholder={placeholder}
          required={required}
          rows={rows ?? 3}
          onChange={handleChange}
          className="ts-settings-input"
        />
      ) : (
        <input
          id={`settings-field-${name}`}
          type={type}
          aria-invalid={invalid || undefined}
          aria-describedby={help ? `settings-help-${name}` : undefined}
          name={name}
          defaultValue={defaultValue}
          maxLength={maxLength}
          placeholder={placeholder}
          required={required}
          onChange={handleChange}
          className="ts-settings-input"
        />
      )}
      {help && <p id={`settings-help-${name}`} className="ts-settings-field__help" role={invalid ? 'alert' : undefined}>{help}</p>}
    </div>
  );
}
