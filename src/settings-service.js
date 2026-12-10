'use strict';

// Apply settings before updating dependent desktop surfaces.
function updateAppSettings(store, partial, onChanged) {
  const next = store.updateSettings(partial || {});
  if (onChanged) onChanged();
  return next;
}

module.exports = { updateAppSettings };
