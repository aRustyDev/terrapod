FROM python:3.14-slim
RUN pip install --no-cache-dir python3-saml==1.16.0 lxml==6.1.3 xmlsec==1.3.18 isodate==0.7.2
WORKDIR /app
COPY main.py /app/main.py
RUN useradd --system --uid 10001 saml
USER saml
EXPOSE 8080
ENTRYPOINT ["python", "/app/main.py"]
