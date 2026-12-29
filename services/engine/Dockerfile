FROM python:3.13-slim
WORKDIR /engine
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY api api
COPY intelligence intelligence
COPY scripts scripts
COPY service service
RUN useradd --system --no-create-home engine
USER engine
EXPOSE 8000
CMD ["uvicorn", "service.main:app", "--host", "0.0.0.0", "--port", "8000"]
