const {
  PLATFORMS, normalizePlatform, readConfig, configFromForm, saveConfig,
} = require('../../utils/appUpdateConfig');

// One page, one form per platform (Android, iOS); each saves only its own gate.
exports.getEdit = async (req, res) => {
  const platforms = [];
  for (const id of Object.keys(PLATFORMS)) {
    let config;
    try {
      config = await readConfig(id);
    } catch (_) {
      config = { latestVersion: null, forceUpdate: false, updateMessage: '', updateUrl: PLATFORMS[id].defaultUrl };
    }
    platforms.push({
      id,
      label: PLATFORMS[id].label,
      defaultUrl: PLATFORMS[id].defaultUrl,
      config: { ...config, latestVersion: config.latestVersion || '' },
    });
  }

  res.render('sitehandler/app-update/edit', {
    title: 'App Update',
    activePage: 'app-update',
    platforms,
  });
};

exports.postSave = async (req, res) => {
  const platform = normalizePlatform(req.body.platform);
  const label = PLATFORMS[platform].label;
  try {
    await saveConfig(platform, configFromForm(platform, req.body));
    req.flash('success_msg', `${label} app update config saved.`);
  } catch (err) {
    req.flash('error_msg', `Failed to save ${label}: ` + err.message);
  }
  res.redirect('/sitehandler/app-update');
};
