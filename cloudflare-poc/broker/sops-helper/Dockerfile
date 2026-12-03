FROM golang:1.26-alpine AS build
WORKDIR /build
COPY go.mod main.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /sops-helper .
ADD https://github.com/getsops/sops/releases/download/v3.13.3/sops-v3.13.3.linux.amd64 /sops
RUN echo "e5bec3346a873ae91d871550f3e698c1aad962aff462a080e40f25fde17fef6b  /sops" | sha256sum -c && chmod 0555 /sops

FROM scratch
COPY --from=build /sops-helper /sops-helper
COPY --from=build /sops /usr/local/bin/sops
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/sops-helper"]
