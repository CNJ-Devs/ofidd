const contracts = new Map([
  ['skills/ofidd/assets/templates/ofidd.schema.json', 'Tracked project config may need migration'],
  ['skills/ofidd/assets/templates/ofidd.local.schema.json', 'Local overrides may need migration'],
  ['skills/ofidd/assets/templates/ofidd.external.schema.json', 'External bindings may need migration'],
  ['skills/ofidd/assets/templates/ofidd.change-tiering-policy.schema.json', 'Change tiering policies may need migration'],
  ['skills/ofidd/assets/templates/ofidd.gitignore', 'Installed ignore rules may leave local state exposed'],
  ['skills/ofidd/assets/templates/labels.yml', 'Synced host labels persist after revert'],
  ['skills/ofidd/scripts/render-templates.mjs', 'Rendered files and recorded digests persist after revert'],
]);

export default function checkRollback({ files }) {
  const reasons = files.filter(file => contracts.has(file)).map(file => contracts.get(file));
  return { required: reasons.length > 0, reasons };
}
