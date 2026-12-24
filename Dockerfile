FROM node:22-bookworm-slim AS web
WORKDIR /app/web
COPY web/package*.json ./
RUN npm ci
# The console publishes the docs and their pictures (web/scripts/sync-docs.mjs).
COPY docs/ /app/docs/
COPY web/ ./
RUN npm run build

# The base of the rust image, without its Rust: rustup installs the one in
# rust-toolchain.toml, so the image needs no version of its own.
FROM buildpack-deps:bookworm AS builder
WORKDIR /app
ENV PATH="/root/.cargo/bin:$PATH"
COPY rust-toolchain.toml ./
RUN curl --proto '=https' --tlsv1.2 --retry 5 -fsSL https://sh.rustup.rs -o /tmp/rustup-init.sh \
    && sh /tmp/rustup-init.sh -y --profile minimal --default-toolchain none \
    && rustup toolchain install \
    && cargo --version
COPY Cargo.toml Cargo.lock ./
COPY crates/ ./crates/
COPY --from=web /app/web/dist ./web/dist
RUN cargo build --locked --release -p vda-server

FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=builder /app/target/release/visp-gate /usr/local/bin/visp-gate
EXPOSE 8080
USER nonroot:nonroot
ENTRYPOINT ["/usr/local/bin/visp-gate"]
