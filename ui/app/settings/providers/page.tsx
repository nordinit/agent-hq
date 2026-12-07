import ProviderConnectionsManager from '@/features/settings/ProviderConnectionsManager';

export default async function SettingsProvidersPage({ searchParams }: { searchParams: Promise<{ runtime?: string }> }) {
  const { runtime } = await searchParams;
  return (
    <div data-tour-target="settings-providers-main">
      <ProviderConnectionsManager mode="settings" initialRuntime={runtime} />
    </div>
  );
}
