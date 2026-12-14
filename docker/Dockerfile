# Test container for the pi-mux extension.
# Without entrypoint: pi is only installed; the configuration is baked into
# the image (settings.json points at /opt/src — the extension sources come
# via bind mount from the repo, changes take effect after /reload).
FROM ubuntu:24.04

ARG NODE_MAJOR=24
ARG PI_PACKAGE=@earendil-works/pi-coding-agent
ARG PI_VERSION=latest
ARG UID=1000
ARG GID=1000

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=en_US.UTF-8 \
    LC_ALL=en_US.UTF-8

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl gnupg git ripgrep jq procps locales tmux \
 && rm -rf /var/lib/apt/lists/* \
 && sed -i 's/^# *en_US.UTF-8/en_US.UTF-8/' /etc/locale.gen && locale-gen \
 && curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g --ignore-scripts "${PI_PACKAGE}@${PI_VERSION}" \
 && npm cache clean --force \
 && pi --version

# Ubuntu 24.04 ships with user "ubuntu" (1000:1000); remove it so the
# UID/GID can be reused from the host (bind mounts), as in the archive setup.
RUN userdel -r ubuntu 2>/dev/null || true \
 && if getent group "${GID}" >/dev/null; then grp="$(getent group "${GID}" | cut -d: -f1)"; \
    else groupadd -g "${GID}" dev && grp=dev; fi; \
    useradd -m -u "${UID}" -g "${grp}" -s /bin/bash dev

# Extension registration + model configuration baked into the image.
# A named volume for /home/dev/.pi is initialized from the image on first
# start — settings.json/models.json survive rebuilds afterwards.
COPY models.json /home/dev/.pi/agent/models.json
COPY tmux.conf /etc/tmux.conf
RUN mkdir -p /home/dev/.pi/agent /workspace /opt/src \
 && printf '{\n  "extensions": ["/opt/src/index.ts"]\n}\n' \
      > /home/dev/.pi/agent/settings.json \
 && chown -R "${UID}:${GID}" /home/dev /workspace /opt/src

USER dev
WORKDIR /workspace
CMD ["bash"]