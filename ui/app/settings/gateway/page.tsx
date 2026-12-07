import { redirect } from 'next/navigation';

export default function SettingsGatewayPage() {
  redirect('/settings/providers?runtime=openclaw');
}
