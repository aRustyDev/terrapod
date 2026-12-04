FROM golang:1.26-alpine AS build
WORKDIR /build
COPY go.mod *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /terrapod-transfer . && mkdir /upload-spool

FROM scratch
COPY --from=build /terrapod-transfer /terrapod-transfer
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build --chown=65532:65532 /upload-spool /tmp
USER 65532:65532
ENV PORT=8080
EXPOSE 8080
ENTRYPOINT ["/terrapod-transfer"]
