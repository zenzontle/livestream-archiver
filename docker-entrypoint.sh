#!/bin/sh
set -e
# YouTube changes often break older yt-dlp releases, so update it on every start unless disabled.
if [ "${YTDLP_AUTO_UPDATE:-true}" = "true" ] && [ -n "$YTDLP_UPDATE_COMMAND" ]; then
  sh -c "$YTDLP_UPDATE_COMMAND" || echo "yt-dlp update failed; using the installed version" >&2
fi
exec node --disable-warning=ExperimentalWarning /app/dist/src/index.js "$@"
