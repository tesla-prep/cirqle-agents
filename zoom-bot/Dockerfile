FROM python:3.14-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

COPY pyproject.toml ./
COPY reception_bot ./reception_bot
RUN pip install --no-cache-dir .

CMD ["reception-bot"]

