/**
 * What is actually on record for a contract, newest first. Stage moves are not
 * stored, so none are inferred: `updated_at` is only the last edit.
 */
export function contractActivity(t, contract, phases = []) {
  if (!contract) return [];
  const time = (date) => (date ? new Date(date).getTime() : -Infinity);
  const events = [];
  // Later phases first: one often starts the instant the previous one ends.
  [...phases].reverse().forEach((p) => {
    const phase = t(p.nameKey || `phaseTimeline.phase${p.phase_number}.name`, p.name);
    if (p.status === 'completed') {
      events.push({ id: `phase-${p.id}`, done: true, date: p.end_date || null, at: time(p.end_date),
        name: t('dashboard.phaseCompleted', '{{phase}}: completed', { phase }) });
    } else if (p.status === 'active' || p.status === 'in_progress') {
      events.push({ id: `phase-${p.id}`, date: p.start_date || null, at: time(p.start_date),
        name: t('dashboard.phaseStarted', '{{phase}}: started', { phase }) });
    }
  });
  if (contract.created_at) {
    // Older contracts carry a creation time hours later than their own phases.
    events.push({ id: 'created', name: t('record.created', 'Created'), date: contract.created_at,
      at: Math.min(time(contract.created_at), ...events.map((e) => e.at).filter(Number.isFinite)) });
  }
  if (contract.status === 'expired') {
    events.push({ id: 'expired', name: t('dashboard.contractExpired', 'Contract expired'),
      date: contract.expiry_date || null, at: time(contract.expiry_date) });
  }
  return events.sort((a, b) => (a.at === b.at ? 0 : b.at - a.at));
}
