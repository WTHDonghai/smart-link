export default {
  appId: 'com.foxhis.smartlinkauto',
  productName: 'Smart Link Auto',
  asar: true,
  directories: {
    output: 'release/desktop',
  },
  files: [
    'dist/**/*',
    'dist-electron/**/*',
    '.env.production',
    'package.json',
  ],
  afterPack: 'scripts/prepareDesktopUpdateMetadata.mjs',
  publish: [{
    provider: 'generic',
    url: 'https://updates.invalid/',
  }],
  win: {
    icon: 'packaging/icon.ico',
    target: ['nsis'],
    artifactName: '${productName}-Setup-${version}-${arch}.${ext}',
  },
  nsis: {
    oneClick: true,
    runAfterFinish: false,
    // 默认策略 FRESH_INSTALL 只在全新安装时建桌面快捷方式；覆盖安装（升级）时若用户曾删过图标就不会再建。
    // 客户机测试反馈「装完没有快捷方式」即此场景，改为总是确保桌面快捷方式存在。
    createDesktopShortcut: 'always',
  },
};
