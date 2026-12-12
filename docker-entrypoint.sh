#!/bin/sh
set -e
# YouTube changes often break older streamlink releases, so update it on every start unless disabled.
if [ "${STREAMLINK_AUTO_UPDATE:-true}" = "true" ] && [ -n "$STREAMLINK_UPDATE_COMMAND" ]; then
  sh -c "$STREAMLINK_UPDATE_COMMAND" || echo "streamlink update failed; using the installed version" >&2
fi
exec node --disable-warning=ExperimentalWarning /app/dist/src/index.js "$@"
