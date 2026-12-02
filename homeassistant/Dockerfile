FROM homeassistant/home-assistant:stable

# Create default_config directory for pre-seeded files
# Home Assistant 2026.11+ includes the built-in Marketplace natively (no manual HACS install needed).
RUN mkdir -p /default_config/custom_components

# Install ha-bambulab integration
RUN cd /default_config/custom_components && \
    wget -O bambu_lab.zip https://github.com/greghesp/ha-bambulab/releases/latest/download/bambu_lab.zip && \
    unzip bambu_lab.zip -d bambu_lab && \
    rm bambu_lab.zip

# Install ha_creality_ws integration (Creality printer support)
# No pre-built release zip available, so download source and extract custom_components
RUN cd /tmp && \
    wget -O ha_creality_ws.tar.gz https://github.com/3dg1luk43/ha_creality_ws/archive/refs/heads/main.tar.gz && \
    tar xzf ha_creality_ws.tar.gz && \
    cp -r ha_creality_ws-main/custom_components/ha_creality_ws /default_config/custom_components/ && \
    rm -rf ha_creality_ws.tar.gz ha_creality_ws-main

# Copy configuration files
COPY configuration.yaml /default_config/configuration.yaml
COPY automations.yaml /default_config/automations.yaml

# Note: We don't pre-seed storage files because HA 2024+ validates them strictly.
# Users complete a one-time onboarding (create name/password), then trusted networks works.

# Copy startup script
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENTRYPOINT ["/entrypoint.sh"]
