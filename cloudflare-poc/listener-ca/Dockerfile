FROM golang:1.24-alpine AS build
WORKDIR /src
COPY go.mod main.go ./
RUN CGO_ENABLED=0 go build -trimpath -o /listener-ca .

FROM alpine:3.21
COPY --from=build /listener-ca /listener-ca
USER 65532:65532
ENTRYPOINT ["/listener-ca"]
