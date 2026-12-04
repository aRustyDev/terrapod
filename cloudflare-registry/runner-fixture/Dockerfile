FROM python:3.14-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends gpg \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 runner
WORKDIR /app
COPY runner.py /app/runner.py
USER runner
EXPOSE 8080
ENTRYPOINT ["python", "-B", "/app/runner.py"]
