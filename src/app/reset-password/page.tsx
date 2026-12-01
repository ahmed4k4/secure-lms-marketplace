import { PasswordInput } from '@/components/password-input';
import { getT } from '@/lib/i18n';
import { resetPasswordAction } from '@/actions/auth';
import { ActionForm, Field } from '@/components/action-form';
import { AuthShell } from '@/components/auth-shell';

export const metadata = { title: 'New password' };

export default async function ResetPage() {
  const { t } = await getT();
  return (
    <AuthShell title={t('auth.reset_title')}>
      <ActionForm action={resetPasswordAction} submitLabel={t('auth.save_password')}>
        <Field label={t('auth.new_password')} htmlFor="password" hint={t('auth.password_hint')}><PasswordInput id="password" name="password" autoComplete="new-password" required minLength={10} maxLength={72} /></Field>
      </ActionForm>
    </AuthShell>
  );
}
