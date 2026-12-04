const NEEDS_PUPPETEER = `It loads puppeteer-core only from your own install, never from the project folder:
request it through the local tool workflow, or set HYPERFRAMES_PUPPETEER_CORE to the
absolute path of a puppeteer-core folder you installed.
Never install packages in the project: that runs the project's .npmrc, overrides and scripts.`;
