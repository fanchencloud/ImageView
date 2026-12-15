#!/bin/sh
set -e

# Update desktop database so the app appears in launchers and
# file-manager "Open With" lists.
if [ -x /usr/bin/update-desktop-database ]; then
  /usr/bin/update-desktop-database -q /usr/share/applications || true
fi

# Refresh the shared MIME database so tga/dds/hdr/exr types resolve.
if [ -x /usr/bin/update-mime-database ]; then
  /usr/bin/update-mime-database -n /usr/share/mime || true
fi

# Compile the default-handlers GSettings schema if present.
if [ -x /usr/bin/glib-compile-schemas ] && [ -d /usr/share/glib-2.0/schemas ]; then
  /usr/bin/glib-compile-schemas /usr/share/glib-2.0/schemas || true
fi

exit 0