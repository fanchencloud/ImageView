#!/bin/sh
set -e

if [ -x /usr/bin/update-desktop-database ]; then
  /usr/bin/update-desktop-database -q /usr/share/applications || true
fi

if [ -x /usr/bin/update-mime-database ]; then
  /usr/bin/update-mime-database -n /usr/share/mime || true
fi

if [ -x /usr/bin/glib-compile-schemas ] && [ -d /usr/share/glib-2.0/schemas ]; then
  /usr/bin/glib-compile-schemas /usr/share/glib-2.0/schemas || true
fi

exit 0