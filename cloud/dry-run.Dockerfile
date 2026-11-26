# Local stand-in for a fresh cloud VM (no GPU): ubuntu:22.04, like Colab, prepared by the same
# setup script the notebook runs. Building the image is itself the fresh-machine test of
# setup-linux-gpu.sh; the dry run then re-runs it (idempotent) and the rest of the notebook.
#
#   docker build -t cardboard-nle-dry -f cloud/dry-run.Dockerfile cloud
FROM ubuntu:22.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get -o Acquire::Retries=10 update -qq && apt-get -o Acquire::Retries=10 install -y -qq python3 > /dev/null
COPY setup-linux-gpu.sh /tmp/setup-linux-gpu.sh
RUN ALLOW_NO_GPU=1 bash /tmp/setup-linux-gpu.sh
