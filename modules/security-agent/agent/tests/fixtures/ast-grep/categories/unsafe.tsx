export const View = ({ html }: { html: string }) => <div dangerouslySetInnerHTML={{ __html: html }} />;
new BrowserWindow({ webPreferences: { sandbox: false } });
