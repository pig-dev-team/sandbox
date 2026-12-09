ARG BASE_IMAGE=registry.cn-hangzhou.aliyuncs.com/vipmaxpro/sandbox:1.11.0-opencode-fast.9
FROM ${BASE_IMAGE}
ENV USER_UID=1000 \
    USER_GID=1000 \
    DISABLE_VNC=true \
    VNC_SERVER_PORT=-1 \
    DISABLE_BROWSER=true \
    DISABLE_CODE_SERVER=true \
    DISABLE_JUPYTER=true \
    DISABLE_NODEJS_REPL=true \
    JUPYTER_POOL_SIZE=0 \
    OPENCODE_SERVER_USERNAME=opencode \
    OPENCODE_DISABLE_AUTOUPDATE=true
LABEL com.pig4cloud.sandbox.runtime-defaults="1"

COPY --chmod=0755 start-opencode /usr/local/bin/pigx-start-opencode
LABEL com.pig4cloud.sandbox.opencode-launcher="2"

COPY --chmod=0555 workspace/ /opt/pigx/workspace/
LABEL com.pig4cloud.sandbox.workspace-tools="3"

# Use the bundled Linux runtime so AIO can retain its existing Node installation.
COPY dsh/requirements.txt /opt/pigx/dsh/requirements.txt
RUN python3 -m pip install --no-cache-dir --only-binary=:all: --no-deps \
    --require-hashes --target /opt/pigx/dsh/runtime -r /opt/pigx/dsh/requirements.txt
COPY --chmod=0755 dsh/cli /usr/local/bin/dsh
COPY dsh/*.cjs dsh/profile.json dsh/cordis.patch.yml /opt/pigx/dsh/
