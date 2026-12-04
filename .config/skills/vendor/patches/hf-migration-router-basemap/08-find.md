const NEEDS_PUPPETEER = `It loads puppeteer-core only from your own install, never from the project folder:
install it from your home folder (cd ~ && npm install --global puppeteer-core), or set
HYPERFRAMES_PUPPETEER_CORE to the absolute path of a puppeteer-core folder you installed.
Never run npm install in the project: that runs the project's .npmrc, overrides and scripts.`;
