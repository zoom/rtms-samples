# Go webhook and RTMS WebSocket receiver.
FROM golang:1.24-bookworm AS build
WORKDIR /src
COPY boilerplate/working_go/go.mod boilerplate/working_go/go.sum ./
RUN go mod download
COPY boilerplate/working_go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/rtms-sample .

FROM gcr.io/distroless/static-debian12:nonroot AS runtime
WORKDIR /app
COPY --from=build /out/rtms-sample /app/rtms-sample
USER nonroot:nonroot
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 CMD ["/app/rtms-sample", "--healthcheck"]
ENTRYPOINT ["/app/rtms-sample"]
