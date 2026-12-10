// Read-only dry run of the inbox against real cron output + daily notes. Prints no message bodies,
// only structure and which daily-note lines each checkbox would control.
//   node scripts/inbox-dryrun.mjs
import { listInbox } from '../server/inbox.mjs';

const { items, unread, today } = listInbox({}, 'inbox');
console.log(`today=${today} items=${items.length} unread=${unread}`);
for (const it of items.slice(0, 25)) {
  const vault = it.tasks.filter((t) => t.source === 'vault');
  const local = it.tasks.filter((t) => t.source === 'local');
  console.log(`${new Date(it.ts).toISOString().slice(0, 16)}  ${it.job_name.slice(0, 34).padEnd(34)}  body=${String(it.body.length).padStart(5)}  vault=${vault.length} local=${local.length}`);
  if (process.argv.includes('--refs')) {
    for (const t of vault) {
      const r = t.refs[t.refs.length - 1];
      const msgLine = it.body.split('\n')[t.line].slice(0, 70);
      console.log(`     msg: ${msgLine}`);
      console.log(`     →   ${r.file}:${r.line + 1} [${r.checked ? 'x' : ' '}] ${r.text.slice(0, 70)}`);
    }
  }
}
