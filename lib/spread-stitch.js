const { ATTACHMENT_MAX_BYTES, fetchAssetBuffer } = require('./kabbak-api');
const { renderSpreadPrint } = require('./spread-print');
const { listTemplates, resolveTemplate } = require('./spread-templates');

async function loadCardBuffers(items, apiKey) {
  const list = Array.isArray(items) ? items : [];
  return Promise.all(list.map(async (item) => {
    let buffer = null;
    try {
      if (item?.imageUrl) buffer = await fetchAssetBuffer(item.imageUrl, { apiKey, maxBytes: ATTACHMENT_MAX_BYTES });
    } catch (error) {
      console.warn('[stitch] card image failed:', item?.name || item?.label || 'card', error?.message || error);
    }
    return { ...item, buffer };
  }));
}

async function stitchSpreadImages(items, {
  spreadId = '',
  title = '',
  description = '',
  footer = '',
  template = '',
  apiKey = '',
} = {}) {
  const loaded = await loadCardBuffers(items, apiKey);
  if (!loaded.length) return null;
  const resolved = resolveTemplate(template);
  return renderSpreadPrint(loaded, {
    spreadId,
    title,
    description,
    footer,
    template: resolved,
  }).then((buffer) => (buffer && buffer.length > ATTACHMENT_MAX_BYTES ? null : buffer));
}

function listPrintTemplates() {
  return listTemplates().map((template) => ({
    id: template.id,
    name: template.name,
    kind: template.kind,
    source: template.sourceLabel || template.kind,
  }));
}

module.exports = {
  stitchSpreadImages,
  listPrintTemplates,
};
