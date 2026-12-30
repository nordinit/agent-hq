import { redirect } from 'next/navigation';
export default async function IntegrationRedirect({ params }: { params: Promise<{id:string}> }) {
  redirect('/settings/integrations/' + encodeURIComponent((await params).id));
}
