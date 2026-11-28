FROM mcr.microsoft.com/playwright:v1.63.0-noble
WORKDIR /app
RUN corepack enable
# Use the branded Google Chrome binary for production browser sessions.
# The Playwright base image provides Chromium, but not necessarily Chrome.
RUN npx playwright install chrome
COPY . .
RUN corepack pnpm install --frozen-lockfile
# Proxy checks use Playwright's headless shell, independently of profile Chrome.
# Use the installed project CLI to select the matching binary revision, and
# preserve other browser installations that may be used by the profile runtime.
RUN node apps/browser-worker/node_modules/playwright/cli.js install --no-remove chromium-headless-shell
RUN corepack pnpm --filter @socio/browser-worker... build
RUN mkdir -p /var/lib/socio/profiles /var/lib/socio/artifacts /var/lib/socio/object-storage /var/log/socio /run/secrets/socio && chown -R pwuser:pwuser /app /var/lib/socio /var/log/socio /run/secrets/socio
ENV NODE_ENV=production
USER pwuser
EXPOSE 3010
CMD ["node", "apps/browser-worker/dist/main.js"]
