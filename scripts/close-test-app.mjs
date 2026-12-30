export async function closeTestApp(application, profilePath) {
  if (!application) return;
  // A final renderer request can still be in flight when Playwright quits.
  // Handle the native quit prompt only in this test's temporary profile.
  await application.evaluate(({ app, dialog }, profile) => {
    if (app.getPath('userData') !== profile) throw Error('Unexpected test profile');
    const show = dialog.showMessageBox.bind(dialog);
    dialog.showMessageBox = async (...args) => {
      const options = args.at(-1);
      if (options.message === '任务仍在运行' && options.buttons?.[1] === '暂停并退出') {
        return { response: 1, checkboxChecked: false };
      }
      return show(...args);
    };
  }, profilePath);
  await application.close();
}
