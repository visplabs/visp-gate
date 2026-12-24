FROM node:26-bookworm-slim AS web
WORKDIR /app/web
COPY web/package*.json ./
RUN npm ci
# The console publishes the docs and their pictures (web/scripts/sync-docs.mjs).
COPY docs/ /app/docs/
COPY web/ ./
RUN npm run build

# The tag's own Rust (1.93) does not build anything: the image's rustup installs
# the version in rust-toolchain.toml when cargo first runs.
FROM rust:1.93-bookworm AS builder
WORKDIR /app
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY crates/ ./crates/
COPY --from=web /app/web/dist ./web/dist
RUN cargo build --locked --release -p vda-server

FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=builder /app/target/release/visp-gate /usr/local/bin/visp-gate
EXPOSE 8080
USER nonroot:nonroot
ENTRYPOINT ["/usr/local/bin/visp-gate"]
