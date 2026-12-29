import { getDb, closeDb } from '../db/client';
import { executeArchives, listArchives, previewArchives } from '../domains/storage/archivePilot';
import { restoreArchive } from '../domains/storage/archiveStore';

async function main([action, id, selection, ...extra]: string[]) {
  const db = getDb();
  if (!id && action === 'preview') return previewArchives(db);
  if (!id && action === 'list') return listArchives(db);
  if (id && action === 'execute' && selection && !extra.length) {
    const result = await executeArchives(db, id, selection.split(',').map(Number));
    if (result.skipped.length) process.exitCode = 1;
    return result;
  }
  if (id && action === 'restore' && !selection) {
    await restoreArchive(db, id);
    return { restored: id };
  }
  throw new Error('Invalid command');
}

main(process.argv.slice(2))
  .then((result) => console.log(JSON.stringify(result, null, 2)))
  .catch(() => {
    console.error(
      'Session archive operation stopped. Check the host configuration and preview, then use list to review recoverable items.',
    );
    process.exitCode = 1;
  })
  .finally(closeDb);
