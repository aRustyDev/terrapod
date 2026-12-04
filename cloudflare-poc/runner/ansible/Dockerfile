FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssh-client && rm -rf /var/lib/apt/lists/* && pip install --no-cache-dir ansible-core==2.18.3 && useradd --create-home --uid 1000 ansible
WORKDIR /opt/terrapod
COPY . /opt/terrapod/
ENTRYPOINT ["python3", "/opt/terrapod/runner.py"]
